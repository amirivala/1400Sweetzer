// supabase/functions/send_news_email/index.ts
//
// Fired by the news_posts publish trigger (shared secret), or by an admin
// from /admin/news.html to re-send. Emails the post via Resend to every
// approved resident who hasn't opted out — or, when the post's
// email_audience is 'owners', only to those whose roster row says they own
// their unit (see migration 00028).
//
// The email carries the whole post, not a teaser: the full body, the cover
// and images, so nobody has to sign in to the site to read a notice. Attached
// files are listed by name and link to the post, where downloading them
// still requires a signed-in, approved resident.
//
// Required Supabase secrets (set with `supabase secrets set ...`):
//   RESEND_API_KEY              — your Resend API key
//   FROM_EMAIL                  — e.g. "onboarding@resend.dev" or "notices@1400nsweetzer.com"
//   FROM_NAME                   — sender display name (defaults to "Sunset Penthouse")
//   SITE_URL                    — public origin of the site (e.g. https://1400nsweetzer.com)
//
// SUPABASE_URL, SUPABASE_ANON_KEY, and SUPABASE_SERVICE_ROLE_KEY are
// auto-injected by the Supabase Functions runtime.

import { createClient, type SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import { renderEmail, escapeHtml, LINK_ATTRS, MUTED_ATTRS } from '../_shared/email_layout.ts';
import { richTextToEmail, findDataImages } from '../_shared/rich_text.ts';

const RESEND_API_KEY     = Deno.env.get('RESEND_API_KEY')!;
const SUPABASE_URL       = Deno.env.get('SUPABASE_URL')!;
const SUPABASE_ANON_KEY  = Deno.env.get('SUPABASE_ANON_KEY')!;
const SERVICE_ROLE_KEY   = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const FROM_EMAIL         = Deno.env.get('FROM_EMAIL')  || 'onboarding@resend.dev';
// Replies from residents land at the board alias (forwarded by ImprovMX
// to all current admins' personal inboxes). Override per-environment
// via the BOARD_REPLY_TO secret in the Supabase dashboard.
const REPLY_TO           = Deno.env.get('BOARD_REPLY_TO') || 'board@1400nsweetzer.com';
const FROM_NAME          = Deno.env.get('FROM_NAME')   || 'Sunset Penthouse';
const SITE_URL           = (Deno.env.get('SITE_URL')   || 'https://1400nsweetzer.com').replace(/\/$/, '');
// Shared secret presented by the news_posts DB trigger (X-Webhook-Secret).
// Lets the server-side trigger invoke this function without a user JWT.
const WEBHOOK_SECRET     = Deno.env.get('NEWS_WEBHOOK_SECRET') || '';

const corsHeaders = {
  'Access-Control-Allow-Origin':  '*',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, x-webhook-secret',
};

type Audience = 'all' | 'owners';

interface Post {
  id: string;
  title: string;
  body: string | null;
  cover_image_url: string | null;
}

// What the email shows besides the post's own text.
interface Media {
  inline: Map<string, string>;                                    // pasted image (data: URI) → hosted URL
  images: { name: string; url: string }[];                        // image attachments, shown in the email
  files:  { name: string; meta: string }[];                       // other attachments, listed by name
}

const ATTACH_BUCKET = 'post-attachments';
// A mail client can't sign in, so an image only shows in the email if its
// URL works on its own: images get a signed URL. The site signs for an hour
// because the reader is right there; an email is opened days or months
// later, so these last a year. Only images are signed. Documents never get
// a standalone link — the email points to the post, and the site hands out
// its usual one-hour link after checking the reader's session.
const IMAGE_URL_TTL = 60 * 60 * 24 * 365;
// Above this an attached image is listed with the files instead of being
// loaded by every mail client that opens the email.
const MAX_SHOWN_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_PASTED_IMAGES = 20;

const isWebUrl = (url: string) => /^https?:\/\//i.test(url);

function fileMeta(name: string, bytes: number | null): string {
  const ext = name.includes('.') ? name.split('.').pop()!.toUpperCase() : 'FILE';
  if (bytes == null) return ext;
  const size = bytes < 1024 ? `${bytes} B`
    : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1).replace(/\.0$/, '')} MB`;
  return `${ext} · ${size}`;
}

// Collects the post's images as URLs a mail client can load, and the names
// of its other attachments. Every step is best-effort: an image that can't
// be hosted or signed is left out (or listed with the files) and the email
// still goes out.
async function prepareMedia(admin: SupabaseClient, post: Post): Promise<Media> {
  const media: Media = { inline: new Map(), images: [], files: [] };
  const bucket = admin.storage.from(ATTACH_BUCKET);

  // Images pasted into the editor live inside the body as data: URIs, which
  // Gmail and Outlook won't display. Store each one and link to it instead.
  // The path is derived from the bytes, so a re-send reuses the same object.
  for (const img of findDataImages(post.body || '').slice(0, MAX_PASTED_IMAGES)) {
    try {
      const bytes = Uint8Array.from(atob(img.base64.replace(/\s+/g, '')), (c) => c.charCodeAt(0));
      const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
      const hash = [...digest.slice(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
      const path = `news/inline/${post.id}/${hash}.${img.mime === 'image/png' ? 'png' : 'jpg'}`;
      const { error } = await bucket.upload(path, bytes, { contentType: img.mime, upsert: true });
      if (error) continue;
      const { data } = await bucket.createSignedUrl(path, IMAGE_URL_TTL);
      if (data?.signedUrl) media.inline.set(img.src, data.signedUrl);
    } catch (e) {
      console.error('pasted image skipped', (e as Error)?.message || e);
    }
  }

  try {
    const { data: atts } = await admin
      .from('post_attachments')
      .select('file_name, mime_type, size_bytes, storage_path')
      .eq('news_post_id', post.id)
      .order('sort_order', { ascending: true })
      .order('created_at', { ascending: true });

    for (const a of atts || []) {
      const show = (a.mime_type === 'image/jpeg' || a.mime_type === 'image/png')
        && (a.size_bytes ?? 0) <= MAX_SHOWN_IMAGE_BYTES;
      const url = show
        ? (await bucket.createSignedUrl(a.storage_path, IMAGE_URL_TTL)).data?.signedUrl
        : null;
      if (url) media.images.push({ name: a.file_name, url });
      else media.files.push({ name: a.file_name, meta: fileMeta(a.file_name, a.size_bytes) });
    }
  } catch (e) {
    console.error('attachments skipped', (e as Error)?.message || e);
  }

  return media;
}

// A full-width image. The width attribute keeps Outlook from rendering a
// phone photo at its native 4000px; the style lets everyone else scale it.
function imageBlock(url: string, alt: string, link: boolean, gap = 16): string {
  const img = `<img src="${escapeHtml(url)}" alt="${escapeHtml(alt)}" width="600" style="display:block;width:100%;max-width:600px;height:auto;border:0;border-radius:8px;" />`;
  return `<p style="margin:0 0 ${gap}px;">${link ? `<a href="${escapeHtml(url)}">${img}</a>` : img}</p>`;
}

function buildEmail(post: Post, audience: Audience, media: Media) {
  const url = `${SITE_URL}/post.html?id=${encodeURIComponent(post.id)}`;
  const body = richTextToEmail(post.body || '', {
    resolveImage: (src) => media.inline.get(src) ?? (isWebUrl(src) ? src : null),
  });

  // Same order as the post page: cover, body, then what's attached.
  const html: string[] = [];
  if (post.cover_image_url && isWebUrl(post.cover_image_url)) {
    html.push(imageBlock(post.cover_image_url, '', false, 24));
  }
  html.push(body.html);
  for (const img of media.images) html.push(imageBlock(img.url, img.name, true));
  // Files are named here but downloaded from the post, behind sign-in.
  if (media.files.length) {
    const heading = media.files.length === 1 ? 'Attachment' : 'Attachments';
    html.push(`<p style="margin:24px 0 8px;"><strong class="sp-ink" style="color:#000000;font-weight:600;">${heading}</strong> <span ${MUTED_ATTRS}>&middot; sign in to download</span></p>`);
    media.files.forEach((f, i) => {
      const gap = i === media.files.length - 1 ? 16 : 8;
      html.push(`<p style="margin:0 0 ${gap}px;"><a href="${escapeHtml(url)}" ${LINK_ATTRS}>${escapeHtml(f.name)}</a> <span ${MUTED_ATTRS}>&middot; ${escapeHtml(f.meta)}</span></p>`);
    });
  }

  // The plain-text part carries no signed links at all: every attachment,
  // images included, is named and found on the post.
  const attached = [...media.images, ...media.files];
  const text = [
    post.title,
    '',
    body.text,
    ...(attached.length ? ['', 'Attachments (sign in on the post to download):', ...attached.map((f) => `- ${f.name}`)] : []),
    '',
    `View on Sunset Penthouse: ${url}`,
  ].join('\n');

  const preview = body.text.replace(/\s+/g, ' ').trim();

  return renderEmail({
    siteUrl: SITE_URL,
    title: post.title,
    bodyHtml: html.join('\n          '),
    cta: { href: url, label: 'View on Sunset Penthouse' },
    // Owners-only notices say so, so a recipient knows why a neighbour who
    // rents didn't get the same email.
    footerNote: audience === 'owners' ? 'This notice was sent to homeowners only.' : undefined,
    previewText: preview.length > 140 ? preview.slice(0, 140).trimEnd() + '\u2026' : preview,
    textBody: text,
  });
}

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders });
  if (req.method !== 'POST') {
    return new Response('Method not allowed', { status: 405, headers: corsHeaders });
  }

  const admin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY);

  // --- Auth: server-side trigger (shared secret) OR admin (session JWT) ---
  const providedSecret = req.headers.get('X-Webhook-Secret') || '';
  const bySecret = WEBHOOK_SECRET.length > 0 && providedSecret === WEBHOOK_SECRET;

  if (!bySecret) {
    const authHeader = req.headers.get('Authorization') || '';
    const userClient = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
      global: { headers: { Authorization: authHeader } },
    });
    const { data: { user }, error: userErr } = await userClient.auth.getUser();
    if (userErr || !user) {
      return new Response('Unauthorized', { status: 401, headers: corsHeaders });
    }
    const { data: callerProfile } = await admin
      .from('profiles').select('role, status').eq('id', user.id).single();
    if (!callerProfile || callerProfile.role !== 'admin' || callerProfile.status !== 'approved') {
      return new Response('Forbidden', { status: 403, headers: corsHeaders });
    }
  }

  // --- Payload ---
  let body: { post_id?: string; force?: boolean; dry_run?: boolean };
  try { body = await req.json(); }
  catch { return new Response('Bad JSON', { status: 400, headers: corsHeaders }); }
  const postId = body.post_id;
  const force = body.force === true;
  // dry_run resolves the audience and returns the recipient list without
  // sending anything or touching email_sent_at — how you confirm an
  // owners-only post really does leave the tenants off.
  const dryRun = body.dry_run === true;
  if (!postId) return new Response('Missing post_id', { status: 400, headers: corsHeaders });

  const json = (obj: unknown, status = 200) =>
    new Response(JSON.stringify(obj), {
      status, headers: { ...corsHeaders, 'Content-Type': 'application/json' },
    });

  // --- Fetch post + re-check send conditions against the DB ---
  const { data: post, error: postErr } = await admin
    .from('news_posts')
    .select('id, title, body, cover_image_url, published, email_residents, email_audience, email_sent_at')
    .eq('id', postId).single();
  if (postErr || !post) return json({ ok: false, error: 'Post not found' }, 404);

  if (!dryRun) {
    if (!post.published)       return json({ ok: true, sent: 0, skipped: true, reason: 'not_published' });
    if (!post.email_residents) return json({ ok: true, sent: 0, skipped: true, reason: 'email_off' });
    if (post.email_sent_at && !force) {
      return json({ ok: true, sent: 0, skipped: true, reason: 'already_sent' });
    }
  }

  // --- Recipients: approved, opted-in residents with an email ---
  const audience: Audience = post.email_audience === 'owners' ? 'owners' : 'all';

  const { data: profiles } = await admin
    .from('profiles').select('id').eq('status', 'approved').eq('email_news_optin', true);
  let optInIds = new Set((profiles || []).map((p) => p.id));

  // Owners-only: keep just the profiles whose roster row says 'owner', so
  // tenants are left off HOA-business notices (assessments, insurance,
  // votes). Ownership has to be confirmable — a profile with no roster row
  // is excluded rather than assumed to be an owner. Approval always links a
  // roster row, so that set should be empty; the editor shows the count
  // either way.
  if (audience === 'owners') {
    const { data: roster } = await admin
      .from('residents').select('profile_id').eq('occupancy_type', 'owner')
      .not('profile_id', 'is', null);
    const ownerIds = new Set((roster || []).map((r) => r.profile_id as string));
    optInIds = new Set([...optInIds].filter((id) => ownerIds.has(id)));
  }

  // listUsers gives us emails. 1000 per page is plenty for one building.
  const { data: usersPage } = await admin.auth.admin.listUsers({ page: 1, perPage: 1000 });
  const recipients = (usersPage?.users || [])
    .filter((u) => optInIds.has(u.id) && !!u.email)
    .map((u) => u.email!);

  if (dryRun) {
    return json({ ok: true, dry_run: true, audience, would_send: recipients.length, recipients });
  }

  if (recipients.length === 0) {
    return json({ ok: true, sent: 0, skipped: true, reason: 'no_recipients', audience });
  }

  // --- Build. A post the builder can't handle is recorded on the row, so the
  // posts list shows "email failed" instead of a send that never arrives. ---
  let html: string, text: string;
  try {
    ({ html, text } = buildEmail(post, audience, await prepareMedia(admin, post)));
  } catch (e) {
    const errText = `build error: ${(e as Error)?.message || e}`.slice(0, 500);
    await admin.from('news_posts').update({ email_send_error: errText }).eq('id', postId);
    return json({ ok: false, sent: 0, error: errText }, 500);
  }

  // --- Send via Resend's batch endpoint ---
  const fromHeader = `${FROM_NAME} <${FROM_EMAIL}>`;
  const batch = recipients.map((to) => ({
    from: fromHeader, reply_to: REPLY_TO, to, subject: post.title, html, text,
  }));

  let resendOk = false;
  let resendParsed: unknown = null;
  try {
    const resendRes = await fetch('https://api.resend.com/emails/batch', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(batch),
    });
    const resendBody = await resendRes.text();
    try { resendParsed = JSON.parse(resendBody); } catch { resendParsed = resendBody; }
    resendOk = resendRes.ok;
  } catch (e) {
    resendParsed = `fetch error: ${(e as Error)?.message || e}`;
  }

  // --- Record outcome on the post (visibility + idempotency) ---
  if (resendOk) {
    await admin.from('news_posts').update({
      email_sent_at: new Date().toISOString(),
      email_sent_count: recipients.length,
      email_send_error: null,
    }).eq('id', postId);
    return json({ ok: true, sent: recipients.length, audience, resend: resendParsed });
  } else {
    const errText = (typeof resendParsed === 'string' ? resendParsed : JSON.stringify(resendParsed)).slice(0, 500);
    await admin.from('news_posts').update({ email_send_error: errText }).eq('id', postId);
    return json({ ok: false, sent: 0, error: errText, resend: resendParsed }, 502);
  }
});
