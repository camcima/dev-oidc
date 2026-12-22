import { PROFILE_DESCRIPTION_MAX_LENGTH, type Config, type Profile } from '@/config/schema.js';
import { profileRevision, redactSecrets } from '@/admin/profiles-routes.js';
import { Html, html, renderToString } from '@/shared/html.js';

const STYLES = `
  body { font-family: system-ui, -apple-system, sans-serif; margin: 0; padding: 2rem; background: #f7f8fa; color: #1a1f2c; max-width: 1100px; }
  h1 { font-size: 1.5rem; margin: 0 0 1.5rem; }
  h2 { font-size: 1.125rem; margin: 2rem 0 1rem; }
  table { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #d0d5dd; border-radius: 8px; overflow: hidden; }
  .section-head { display: flex; align-items: center; justify-content: space-between; margin: 2rem 0 1rem; }
  .section-head h2 { margin: 0; }
  .primary { background: #1f6feb; border-color: #1f6feb; color: #fff; }
  .primary:hover { background: #155ac7; border-color: #155ac7; }
  th, td { text-align: left; padding: 0.75rem 1rem; border-bottom: 1px solid #eaecf0; vertical-align: middle; }
  th { background: #f9fafb; font-weight: 600; font-size: 0.875rem; color: #667085; }
  tr:last-child td { border-bottom: none; }
  button { font: inherit; cursor: pointer; padding: 0.375rem 0.75rem; border: 1px solid #d0d5dd; border-radius: 6px; background: #fff; }
  button.danger { color: #b42318; border-color: #fda29b; }
  button:hover { border-color: #1f6feb; }
  .actions { display: flex; gap: 0.5rem; align-items: center; }
  .actions form { margin: 0; }
  .json { background: #fff; border: 1px solid #d0d5dd; border-radius: 8px; padding: 1rem; white-space: pre; overflow-x: auto; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8125rem; }
  form.edit { display: grid; grid-template-columns: auto 1fr; gap: 0.5rem 1rem; align-items: center; max-width: 600px; background: #fff; padding: 1rem; border: 1px solid #d0d5dd; border-radius: 8px; }
  form.edit input, form.edit textarea { font: inherit; padding: 0.375rem 0.5rem; border: 1px solid #d0d5dd; border-radius: 4px; }
  form.edit textarea { min-height: 4rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 0.8125rem; }
  form.edit .hint { grid-column: 2; margin-top: -0.25rem; color: #667085; font-size: 0.8125rem; }
  form.edit .wide { grid-column: 1 / -1; display: flex; gap: 0.5rem; justify-content: flex-end; }
  .banner { background: #fef7c3; border: 1px solid #fec84b; padding: 0.5rem 1rem; border-radius: 6px; margin-bottom: 1rem; display: none; }
  .banner.visible { display: block; }
  dialog.edit-dialog { border: 1px solid #d0d5dd; border-radius: 10px; padding: 0; background: #fff; max-width: 640px; width: calc(100vw - 2rem); box-shadow: 0 10px 40px rgba(16, 24, 40, 0.18); }
  dialog.edit-dialog::backdrop { background: rgba(16, 24, 40, 0.45); }
  dialog.edit-dialog .dialog-head { display: flex; align-items: center; justify-content: space-between; padding: 0.875rem 1.125rem; border-bottom: 1px solid #eaecf0; }
  dialog.edit-dialog .dialog-head h3 { margin: 0; font-size: 1rem; font-weight: 600; }
  dialog.edit-dialog form.edit { border: none; border-radius: 0; max-width: none; padding: 1rem 1.125rem; }
`.trim();

// nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag
const SAFE_STYLES = new Html(STYLES); // module-level const string literal, never externally controlled

// Every optional profile field gets an input on both forms. Leaving one blank
// submits an explicit null, which the API reads as "clear this field" — see
// mergeRawProfile in admin/profiles-routes.ts.
//
// Element ids are `<prefix>-<field>`, where the prefix is `add` or
// `edit-<row index>`. Building them from the profile id let a profile named
// "new" share every id with the add form, and "hint-foo"'s description input
// take the id of "foo"'s hint. The client script finds fields by name, so it
// does not depend on these ids.
function optionalFieldRows(prefix: string, profile?: Profile): Html {
  const verified = profile?.emailVerified;
  return html`<label for="${prefix}-description">Description</label>
    <input
      name="description"
      id="${prefix}-description"
      maxlength="${PROFILE_DESCRIPTION_MAX_LENGTH}"
      aria-describedby="${prefix}-description-hint"
      value="${profile?.description ?? ''}"
    />
    <small class="hint" id="${prefix}-description-hint"
      >Shown on the login page only; never sent in tokens.</small
    >
    <label for="${prefix}-givenName">Given name</label>
    <input name="givenName" id="${prefix}-givenName" value="${profile?.givenName ?? ''}" />
    <label for="${prefix}-familyName">Family name</label>
    <input name="familyName" id="${prefix}-familyName" value="${profile?.familyName ?? ''}" />
    <label for="${prefix}-avatar">Avatar URL</label>
    <input name="avatar" id="${prefix}-avatar" type="url" value="${profile?.avatar ?? ''}" />
    <label for="${prefix}-locale">Locale</label>
    <input name="locale" id="${prefix}-locale" value="${profile?.locale ?? ''}" />
    <label for="${prefix}-hostedDomain">Hosted domain</label>
    <input name="hostedDomain" id="${prefix}-hostedDomain" value="${profile?.hostedDomain ?? ''}" />
    <label for="${prefix}-emailVerified">Email verified</label>
    <select name="emailVerified" id="${prefix}-emailVerified">
      <option value="" ${verified === undefined && new Html('selected')}>(unset)</option>
      <option value="true" ${verified === true && new Html('selected')}>true</option>
      <option value="false" ${verified === false && new Html('selected')}>false</option>
    </select>`;
}

function profileEditForm(profile: Profile, index: number, apiBase: string): Html {
  const prefix = `edit-${index}`;
  const claimsJson = JSON.stringify(profile.claims, null, 2);
  return html`<form
    class="edit"
    data-api="${apiBase}/${encodeURIComponent(profile.id)}"
    data-method="PUT"
    data-revision="${profileRevision(profile)}"
    method="post"
  >
    <label for="${prefix}-id">ID</label>
    <input name="id" id="${prefix}-id" value="${profile.id}" required readonly />
    <label for="${prefix}-displayName">Display name</label>
    <input name="displayName" id="${prefix}-displayName" value="${profile.displayName}" required />
    <label for="${prefix}-email">Email</label>
    <input name="email" id="${prefix}-email" type="email" value="${profile.email}" required />
    ${optionalFieldRows(prefix, profile)}
    <label for="${prefix}-claims">Claims (JSON)</label>
    <textarea name="claims" id="${prefix}-claims">${claimsJson}</textarea>
    <div class="wide">
      <button type="button" data-dialog-close>Cancel</button>
      <button type="submit">Save</button>
    </div>
  </form>`;
}

function profileAddForm(apiBase: string): Html {
  return html`<form class="edit" data-api="${apiBase}" data-method="POST" method="post">
    <label for="add-id">ID</label>
    <input name="id" id="add-id" value="" required />
    <label for="add-displayName">Display name</label>
    <input name="displayName" id="add-displayName" value="" required />
    <label for="add-email">Email</label>
    <input name="email" id="add-email" type="email" value="" required />
    ${optionalFieldRows('add')}
    <label for="add-claims">Claims (JSON)</label>
    <textarea name="claims" id="add-claims">{}</textarea>
    <div class="wide">
      <button type="button" data-dialog-close>Cancel</button>
      <button type="submit">Add</button>
    </div>
  </form>`;
}

function profileRow(profile: Profile, index: number, apiBase: string): Html {
  const claimsCount = Object.keys(profile.claims).length;
  return html`<tr>
    <td>${profile.id}</td>
    <td>${profile.displayName}</td>
    <td>${profile.email}</td>
    <td>${claimsCount} claim(s)</td>
    <td>
      <div class="actions">
        <button type="button" data-edit-dialog="${profile.id}">Edit</button>
        <form
          data-api="${apiBase}/${encodeURIComponent(profile.id)}"
          data-method="DELETE"
          method="post"
        >
          <button type="submit" class="danger">Delete</button>
        </form>
      </div>
      <dialog id="edit-dialog-${profile.id}" class="edit-dialog">
        <div class="dialog-head">
          <h3>Edit profile — ${profile.displayName}</h3>
          <button type="button" data-dialog-close aria-label="Close">✕</button>
        </div>
        ${profileEditForm(profile, index, apiBase)}
      </dialog>
    </td>
  </tr>`;
}

export interface RenderAdminPageInput {
  config: Config;
  slug: string;
}

export function renderAdminPage(input: RenderAdminPageInput): string {
  const config = input.config;
  const apiBase =
    input.slug === '(legacy)' ? '/admin/api/profiles' : `/admin/api/${input.slug}/profiles`;

  // Build client script per-render so we can embed the slug literal via
  // JSON.stringify (which produces a safe JS string literal).
  const clientScript = `
  (function() {
    const banner = document.getElementById('reload-banner');
    const slug = ${JSON.stringify(input.slug)};
    const es = new EventSource('/admin/events');
    es.addEventListener('config-changed', function(ev) {
      try {
        const data = JSON.parse(ev.data);
        if (data.slug !== slug && slug !== '(legacy)') return;
      } catch (e) { /* fallback: show banner anyway */ }
      if (banner) banner.classList.add('visible');
    });

    document.getElementById('reload-link').addEventListener('click', function(e) {
      e.preventDefault();
      window.location.reload();
    });

    document.body.addEventListener('click', function(ev) {
      const target = ev.target;
      if (!(target instanceof HTMLElement)) return;

      const edit = target.closest('[data-edit-dialog]');
      if (edit instanceof HTMLElement) {
        const id = edit.dataset.editDialog;
        const dialog = id ? document.getElementById('edit-dialog-' + id) : null;
        if (dialog instanceof HTMLDialogElement) dialog.showModal();
        return;
      }

      const opener = target.closest('[data-open-dialog]');
      if (opener instanceof HTMLElement) {
        const id = opener.dataset.openDialog;
        const dialog = id ? document.getElementById(id) : null;
        if (dialog instanceof HTMLDialogElement) dialog.showModal();
        return;
      }

      const closer = target.closest('[data-dialog-close]');
      if (closer instanceof HTMLElement) {
        const dialog = closer.closest('dialog');
        if (dialog instanceof HTMLDialogElement) dialog.close();
      }
    });

    document.body.addEventListener('submit', async function(ev) {
      const form = ev.target;
      if (!(form instanceof HTMLFormElement)) return;
      if (!form.dataset.api) return;
      ev.preventDefault();
      const method = form.dataset.method || 'POST';
      const url = form.dataset.api;
      let body = undefined;
      if (method === 'POST' || method === 'PUT') {
        const optional = ['description', 'givenName', 'familyName', 'avatar', 'locale', 'hostedDomain'];
        const data = {};
        for (const el of form.elements) {
          const editable = el instanceof HTMLInputElement
            || el instanceof HTMLTextAreaElement
            || el instanceof HTMLSelectElement;
          if (!editable) continue;
          if (!el.name) continue;
          if (el.name === 'claims') {
            try { data[el.name] = el.value ? JSON.parse(el.value) : {}; }
            catch (e) { alert('Invalid JSON in claims'); return; }
          } else if (el.name === 'emailVerified') {
            // Tri-state select: "" means unset, otherwise a real boolean.
            data[el.name] = el.value === '' ? null : el.value === 'true';
          } else if (optional.indexOf(el.name) !== -1) {
            // Blank optional field means "clear it", which the API spells null.
            data[el.name] = el.value.trim() === '' ? null : el.value.trim();
          } else {
            data[el.name] = el.value;
          }
        }
        body = JSON.stringify(data);
      }
      const headers = body ? { 'content-type': 'application/json' } : {};
      if (form.dataset.revision) headers['if-match'] = form.dataset.revision;
      const res = await fetch(url, {
        method,
        headers,
        body,
      });
      if (res.ok) {
        window.location.reload();
      } else {
        const err = await res.json().catch(function() { return { error: 'unknown' }; });
        alert(err.error_description || err.details || err.error || 'Request failed');
      }
    });
  })()
`.trim();
  // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag
  const safeClientScript = new Html(clientScript); // slug embedded via JSON.stringify — safe JS literal

  // The raw-config dump sits inside a <div> element body. Quotes are not
  // dangerous in element-text context, only in attribute values. Standard
  // escape would convert " to &quot;, which is correct but visually noisy
  // for a JSON dump. Escape only the chars that break out of element-text.
  const configJson = JSON.stringify(redactSecrets(config), null, 2);
  const safeJson = configJson.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  // nosemgrep: javascript.lang.security.audit.unknown-value-with-script-tag.unknown-value-with-script-tag
  const safeJsonHtml = new Html(safeJson); // escapes &, <, > — safe for element-text context

  const doc = html`<!doctype html>
    <html lang="en">
      <head>
        <meta charset="utf-8" />
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>dev-oidc Admin</title>
        <style>
          ${SAFE_STYLES}
        </style>
      </head>
      <body>
        <h1>dev-oidc Admin</h1>
        <div id="reload-banner" class="banner">
          Config changed on disk. <a id="reload-link" href="#">Reload</a>
        </div>

        <div class="section-head">
          <h2>Profiles (${config.profiles.length})</h2>
          <button type="button" class="primary" data-open-dialog="add-dialog">Add profile</button>
        </div>
        <table>
          <thead>
            <tr>
              <th>ID</th>
              <th>Name</th>
              <th>Email</th>
              <th>Claims</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            ${config.profiles.map((p, i) => profileRow(p, i, apiBase))}
          </tbody>
        </table>

        <dialog id="add-dialog" class="edit-dialog">
          <div class="dialog-head">
            <h3>Add profile</h3>
            <button type="button" data-dialog-close aria-label="Close">✕</button>
          </div>
          ${profileAddForm(apiBase)}
        </dialog>

        <h2>Raw config</h2>
        <div class="json">${safeJsonHtml}</div>

        <script>
          ${safeClientScript};
        </script>
      </body>
    </html>`;

  return renderToString(doc);
}
