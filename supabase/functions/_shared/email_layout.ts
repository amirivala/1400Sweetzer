// Shared chrome for every Sunset Penthouse email (resident news, welcome,
// signup notification, board messages — and, via a pasted copy, the
// Supabase magic-link template).
//
// The look is deliberately plain: wordmark, bold headline, body, one button,
// a hairline and a small grey footer, left-aligned in a 600px column with no
// card around it. Light by default; clients that honor prefers-color-scheme
// (Apple Mail, iOS Mail, Outlook.com) get the dark palette. Gmail ignores
// the media query and shows the light one.
//
//              light      dark
//   page       #ffffff    #111111
//   headline   #000000    #ffffff
//   body       #171717    #ededed
//   footer     #666666    #7d7d7d
//   hairline   #eaeaea    #333333
//   button     #171717    #ededed   (label #ffffff / #0a0a0a)
//   link       #0068d6    #52a8ff

export const BUILDING_NAME    = 'Sunset Penthouse';
export const BUILDING_ADDRESS = '1400 N Sweetzer Ave, West Hollywood, CA 90069';

const SANS = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,'Helvetica Neue',Arial,sans-serif";
// Same face and metrics as .top-bar__brand-name on the site.
const WORDMARK_FONT = "'Helvetica Neue',Helvetica,-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Arial,sans-serif";

// Attribute strings for content the callers build themselves, so links and
// secondary text pick up the dark palette too.
export const LINK_ATTRS  = 'class="sp-link" style="color:#0068d6;text-decoration:underline;"';
export const MUTED_ATTRS = 'class="sp-muted" style="color:#666666;"';

export interface EmailCta {
  href: string;
  label: string;
}

export interface EmailInput {
  siteUrl: string;          // public origin of the site, no trailing slash
  title: string;            // headline, plain text
  bodyHtml: string;         // trusted, pre-escaped HTML — build it with p()
  cta?: EmailCta;           // the one button, if the email has an action
  footerNote?: string;      // optional first footer line, plain text
  // Where "reach out to the admins" points. Defaults to the site's contact
  // page; pass null to leave the line out (emails that go to the admins).
  helpHref?: string | null;
  previewText: string;      // inbox preview, plain text
  textBody: string;         // plain-text content; the footer is appended
}

export interface RenderedEmail {
  html: string;
  text: string;
}

export function escapeHtml(s: string): string {
  return String(s ?? '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** A body paragraph. `html` must already be escaped. */
export function p(html: string): string {
  return `<p style="margin:0 0 16px;">${html}</p>`;
}

export function renderEmail(input: EmailInput): RenderedEmail {
  const { siteUrl, title, bodyHtml, cta, footerNote, previewText, textBody } = input;
  const helpHref = input.helpHref === undefined ? `${siteUrl}/contact.html` : input.helpHref;
  const copyright = `Copyright © ${new Date().getFullYear()} ${BUILDING_NAME}. All rights reserved.`;

  const safeTitle = escapeHtml(title);
  const footerLink = (href: string, label: string) =>
    `<a href="${escapeHtml(href)}" class="sp-muted" style="color:#666666;text-decoration:underline;">${label}</a>`;

  const button = cta
    ? `
        <tr><td style="padding:16px 0 0;">
          <table role="presentation" cellpadding="0" cellspacing="0" border="0">
            <tr>
              <td class="sp-btn" bgcolor="#171717" style="background:#171717;border-radius:6px;mso-padding-alt:0 20px;">
                <a href="${escapeHtml(cta.href)}" class="sp-btn-a" style="display:inline-block;padding:0 20px;font-family:${SANS};font-size:16px;line-height:40px;font-weight:500;color:#ffffff;text-decoration:none;border-radius:6px;">${escapeHtml(cta.label)}</a>
              </td>
            </tr>
          </table>
        </td></tr>`
    : '';

  const footer = [
    footerNote ? escapeHtml(footerNote) : '',
    helpHref ? `If you'd like to report an issue, reach out to ${footerLink(helpHref, 'the admins')}.` : '',
  ].filter(Boolean).map((line) => `<p style="margin:0 0 8px;">${line}</p>`).join('\n            ');

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta name="x-apple-disable-message-reformatting" />
  <meta name="color-scheme" content="light dark" />
  <meta name="supported-color-schemes" content="light dark" />
  <title>${safeTitle}</title>
  <!--[if mso]>
  <style>
    * { font-family: 'Segoe UI', Arial, sans-serif !important; }
    table, td { border-collapse: collapse; mso-table-lspace: 0; mso-table-rspace: 0; }
  </style>
  <![endif]-->
  <style>
    :root { color-scheme: light dark; supported-color-schemes: light dark; }
    body { margin: 0 !important; padding: 0 !important; width: 100% !important; }
    img  { -ms-interpolation-mode: bicubic; border: 0; outline: none; text-decoration: none; }
    /* iOS turns the street address into a blue link; keep it footer-grey. */
    a[x-apple-data-detectors] { color: inherit !important; text-decoration: none !important; }
    @media (prefers-color-scheme: dark) {
      .sp-bg    { background: #111111 !important; }
      .sp-ink   { color: #ffffff !important; }
      .sp-text  { color: #ededed !important; }
      .sp-muted { color: #7d7d7d !important; }
      .sp-rule  { border-color: #333333 !important; }
      .sp-btn   { background: #ededed !important; }
      .sp-btn-a { color: #0a0a0a !important; }
      .sp-link  { color: #52a8ff !important; }
      .sp-quote { border-color: #333333 !important; color: #a1a1a1 !important; }
    }
  </style>
</head>
<body class="sp-bg" style="margin:0;padding:0;background:#ffffff;">

  <!-- Inbox preview line. The trailing padding stops clients from pulling
       the wordmark or body copy in after it. -->
  <div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;color:transparent;mso-hide:all;">
    ${escapeHtml(previewText)}
    &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847;
    &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847; &#847;
  </div>

  <table role="presentation" class="sp-bg" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background:#ffffff;">
    <tr><td align="center" style="padding:24px 20px 48px;">

      <table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;">
        <tr><td align="left">
          <a href="${escapeHtml(siteUrl)}" class="sp-ink" style="display:inline-block;color:#000000;text-decoration:none;font-family:${WORDMARK_FONT};font-size:24px;line-height:22px;font-weight:300;letter-spacing:-0.01em;">Sunset<br />Penthouse</a>
        </td></tr>

        <tr><td align="left" style="padding:42px 0 0;">
          <h1 class="sp-ink" style="margin:0;color:#000000;font-family:${SANS};font-size:24px;line-height:32px;font-weight:600;letter-spacing:-0.02em;">${safeTitle}</h1>
        </td></tr>

        <tr><td align="left" class="sp-text" style="padding:22px 0 0;color:#171717;font-family:${SANS};font-size:16px;line-height:24px;">
          ${bodyHtml}
        </td></tr>
${button}
        <tr><td style="padding:${cta ? 76 : 60}px 0 0;">
          <div class="sp-rule" style="border-top:1px solid #eaeaea;font-size:0;line-height:0;">&nbsp;</div>
        </td></tr>

        <tr><td align="left" class="sp-muted" style="padding:32px 0 0;color:#666666;font-family:${SANS};font-size:14px;line-height:21px;">
            ${footer}
            <p style="margin:0;">${escapeHtml(copyright)}<br />${escapeHtml(BUILDING_ADDRESS)}</p>
        </td></tr>
      </table>

    </td></tr>
  </table>
</body>
</html>`;

  const text = [
    textBody.trim(),
    '',
    '--',
    footerNote || null,
    helpHref ? `If you'd like to report an issue, reach out to the admins: ${helpHref}` : null,
    copyright,
    BUILDING_ADDRESS,
  ].filter((line) => line !== null).join('\n');

  return { html, text };
}
