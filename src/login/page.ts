import type { Branding, Profile } from '@/config/schema.js';
import { Html, html, renderToString } from '@/shared/html.js';
import { STATIC_STYLES } from '@/login/styles.js';

export interface RenderLoginPageInput {
  pendingAuthId: string;
  profiles: readonly Profile[];
  branding: Branding;
  actionUrl: string;
  /** Null when this server has no admin UI, so the link would only 404. */
  adminUrl: string | null;
}

export function renderLoginPage(input: RenderLoginPageInput): string {
  const { pendingAuthId, profiles, branding, actionUrl, adminUrl } = input;

  const adminLink =
    adminUrl === null ? '' : html`<a class="admin-link" href="${adminUrl}">Manage profiles →</a>`;

  const logo = branding.logoUrl
    ? html`<img class="logo" src="${branding.logoUrl}" alt="${branding.title} logo" />`
    : '';

  // The description line, newline and indent included, is emitted only when
  // the profile has one, so a card without it is byte-for-byte the v0.8.0
  // markup.
  // prettier-ignore
  const tiles = profiles.map(
    (p) => html`<form class="tile" method="post" action="${actionUrl}">
      <input type="hidden" name="pendingAuthId" value="${pendingAuthId}" />
      <input type="hidden" name="profileId" value="${p.id}" />
      <button type="submit" class="tile">
        <div class="name">${p.displayName}</div>
        <div class="email">${p.email}</div>${p.description !== undefined && html`
        <div class="description">${p.description}</div>`}
      </button>
    </form>`,
  );

  const doc = html`<!doctype html>
    <html lang="en" style="--accent: ${branding.accentColor}">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>${branding.title}</title>
        <style>
          ${new Html(STATIC_STYLES)}
        </style>
      </head>
      <body>
        ${logo}
        <h1>${branding.title}</h1>
        ${profiles.length === 0 && html`<p>No profiles configured. Add one to sign in.</p>`}
        <div class="grid">${tiles}</div>
        ${adminLink}
      </body>
    </html>`;

  return renderToString(doc);
}
