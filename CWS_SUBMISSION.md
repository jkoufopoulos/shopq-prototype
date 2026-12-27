# Chrome Web Store Pre-Submission Checklist

Everything needed before uploading to the Chrome Web Store.

---

## Code Readiness (all passing)

- [x] Manifest V3 compliant
- [x] `minimum_chrome_version`: "116"
- [x] Icons: 16, 48, 128px present and referenced in manifest
- [x] CSP configured (`script-src 'self'`, no `unsafe-eval`)
- [x] No remote code loading (no `eval()`, no fetched scripts)
- [x] No `unlimitedStorage` permission
- [x] XSS prevention: `escapeHtml()` on all user-controlled content
- [x] Message sender validation (`isTrustedSender()`)
- [x] Rate limiting on message handlers
- [x] In-sidebar onboarding wizard on first install (see `returns-sidebar-inner.js`)
- [ ] Privacy policy (`docs/privacy.html`) is online

---

## GCP / OAuth Setup

- [ ] **⚠️ Restricted-scope security assessment (CASA) — resolve this FIRST**
  - `gmail.readonly` is a Google-restricted scope. Apps requesting restricted
    scopes must complete an annual third-party security assessment (CASA),
    assigned to assurance level AL1/AL2 based on Google's own risk evaluation
    (user count, scopes, other signals) — not a simple fixed threshold.
  - Reclaim's architecture sends email content off-device to our own backend
    for Gemini extraction (transient, not persisted) — this is the kind of
    "restricted data reaching a third-party server" pattern third-party CASA
    guides describe as triggering the requirement. When required, CASA
    typically takes 4–12+ weeks, which changes any near-term ship date.
  - Google's Trust & Safety team only confirms whether it applies *after* you
    submit the OAuth consent screen for verification — this isn't resolvable
    by reading docs alone. Submit for verification early specifically to get
    this answer, not after everything else is ready.
  - Sources: [OAuth Verification Requirements](https://support.google.com/cloud/answer/13463073), [Security Assessment Requirements](https://support.google.com/cloud/answer/13465431)

- [ ] **OAuth consent screen in production mode**
  - Go to [GCP Console → APIs & Services → OAuth consent screen](https://console.cloud.google.com/apis/credentials/consent?project=relaim)
  - Must be "In production" (not "Testing") — CWS reviewers won't be in your test users list
  - Verify scopes listed: `gmail.readonly`, `userinfo.profile`

- [ ] **OAuth client ID matches**
  - Extension manifest `oauth2.client_id`: `142227390702-a1v5icgnl8sjc1e7t87gono0ebl55q6v.apps.googleusercontent.com`
  - This must be a "Chrome App" type client in GCP
  - After CWS assigns a stable extension ID, update GCP authorized origins

- [ ] **Backend API accessible**
  ```bash
  curl -s https://reclaim-api-142227390702.us-central1.run.app/health
  ```
  Must return 200 during CWS review period. Cloud Run cold starts are OK.

---

## Store Listing Assets (required)

- [ ] **Short description** (up to 132 chars)
  > Finds your online orders in Gmail, tracks when each return window closes, and reminds you before it does.

- [ ] **Detailed description** (up to 4000 chars)
  - What it does (scan Gmail for purchases, extract deadlines, track returns)
  - How it works (3 bullets: scan, extract, track)
  - Privacy: say that purchase emails go to our server and to Gemini, and that orders are saved only in the browser
  - Adapt from `README.md`

- [ ] **Screenshots** (1280x800 or 640x400, PNG or JPG, 2-5 images)
  1. Gmail sidebar showing return cards list
  2. Return card detail view with deadline and evidence
  3. In-sidebar onboarding wizard
  4. (Optional) Popup showing active returns count
  5. (Optional) Expiring-soon notification

- [ ] **Promotional tile** (440x280, PNG or JPG)
  - Marquee image for the store listing

- [ ] **Category**: Productivity

- [ ] **Language**: English

---

## Privacy & Compliance

- [ ] **Privacy policy URL** — publicly accessible
  - Turn on GitHub Pages (Settings → Pages → branch `main`, folder `/docs`), then open the page
  - URL to enter in the CWS dashboard: `https://jkoufopoulos.github.io/shopq-prototype/privacy.html`

- [ ] **CWS Privacy Practices form** — declare what data you access:
  | Data Type | Collected? | Usage |
  |---|---|---|
  | Personal communications | Yes (read-only) | Purchase emails go to our server and to Gemini, only to find orders and deadlines |
  | Personally identifiable info | Yes | Google account ID, name and picture. InboxSDK sends its maker, Streak, a hash of the Gmail address |
  | Location | Yes | IP address, in our server logs |
  | Health info | Yes | Order emails can name health products, such as a pharmacy order |
  | Authentication info | Yes | Google OAuth token, sent to our server to prove who is asking |
  | Financial info | Yes | Order amounts, saved in the browser only |
  | User activity | Yes | InboxSDK reports to Streak which Gmail features are used |
  | Web history | No | Only Gmail |

- [ ] **Single purpose description** — CWS requires a clear single purpose:
  > "Track return windows on online purchases detected in Gmail"

- [ ] **Permissions justification** — CWS may ask why you need each permission:
  | Permission | Justification |
  |---|---|
  | `identity` | OAuth authentication with Google to read Gmail |
  | `storage` | Store return card data locally in the browser |
  | `scripting` | Inject content script for InboxSDK sidebar |
  | `notifications` | Alert users about expiring return deadlines |
  | `alarms` | Schedule periodic background scans |
  | Host: `mail.google.com` | Read purchase emails from Gmail |
  | Host: `googleapis.com` | Gmail API and OAuth token endpoints |
  | Host: `reclaim-api-...` | Backend API for AI extraction |

---

## Build & Package

```bash
cd extension
npm run package    # builds, then writes extension/reclaim-extension.zip
```

- [ ] Verify zip contains: `manifest.json`, `background.js`, `popup.html`, `popup.js`, `returns-sidebar.html`, `returns-sidebar-inner.js`, `theme.css`, `theme-sync.js`, `pageWorld.js`, `styles.css`, `dist/`, `icons/`, `modules/`
  (`onboarding.html`/`onboarding.js` no longer exist — onboarding is now an in-sidebar wizard, see `returns-sidebar-inner.js`)
- [ ] Verify zip does NOT contain: `node_modules/`, `src/`, test files, config files

---

## Submission Steps

1. Go to [Chrome Web Store Developer Dashboard](https://chrome.google.com/webstore/devconsole)
2. Pay one-time $5 developer fee (if not already registered)
3. Click "New Item" → upload `reclaim-extension.zip`
4. Fill in store listing (description, screenshots, category)
5. Fill in privacy practices form
6. Enter privacy policy URL
7. Submit for review

**Review timeline**: Typically 1-3 business days. Extensions requesting `gmail.readonly` may get extra scrutiny.

---

## Post-Submission

- [ ] Monitor developer dashboard for review feedback
- [ ] If rejected, check email for specific policy violations
- [ ] After approval, verify the published listing looks correct
- [ ] Test installing from the CWS listing (clean Chrome profile)
- [ ] Update `homepage_url` in manifest to point to CWS listing URL
