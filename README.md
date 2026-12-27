# Reclaim

A Chrome extension that finds your online orders in Gmail, tracks when each return window closes, and reminds you before it does.

It is free and still being tested. It is not in the Chrome Web Store yet.

## How it works

1. The extension searches Gmail for emails that Gmail lists under Purchases.
2. It sends them to a small server, which uses Google's Gemini AI to pick out the store, the items, the dates and the return policy.
3. If an email states a return date, Reclaim uses it. If not, it estimates one from the store's usual return window in [`config/merchant_rules.yaml`](config/merchant_rules.yaml), or from 30 days if the store isn't listed there.
4. Your orders are saved in your browser and shown in a sidebar in Gmail. While Chrome is open, you get a reminder 7, 3 and 1 days before a window closes.

The server keeps no emails and no orders. The [privacy policy](https://jkoufopoulos.github.io/shopq-prototype/privacy.html) lists everything that is sent and to whom.

Deadlines can be wrong. Reclaim doesn't know about holiday extensions, or about items with a shorter window, such as electronics. Check the store's own policy before you rely on a date.

## Run your own copy

Google sign-in is tied to the ID of one extension, so your copy needs its own Google Cloud project and its own server.

1. **Extension.** Build it, then open `chrome://extensions`, turn on Developer mode, choose *Load unpacked* and select the `extension` folder. Note the ID that Chrome shows.
   ```bash
   cd extension && npm install && npm run build
   ```
2. **Google sign-in.** In your Google Cloud project, turn on the Gmail API and create an OAuth client of type *Chrome Extension* for that ID. Put its client ID under `oauth2` in `extension/manifest.json`.
3. **Server.** Fill in `.env`, then start it:
   ```bash
   cp .env.example .env
   uv sync
   uv run uvicorn reclaim.api.app:app --reload
   ```
4. **Connect them.** Put your server's address in `API_BASE_URL` in `extension/modules/shared/config.js`, and in `host_permissions` and `connect-src` in `extension/manifest.json`.

## Development

```bash
make ci                                # server: lint, types and tests
cd extension && npm test               # extension
cd extension && npm run test:e2e       # extension in a real browser
cd extension && npm run package        # zip for the Chrome Web Store
./deploy.sh                            # server to Google Cloud Run
```

| Folder | Contents |
|---|---|
| `extension/` | Chrome extension (Manifest V3, InboxSDK) |
| `reclaim/` | Server (Python, FastAPI, Gemini). It has no database. |
| `config/` | Return windows by store |
| `docs/` | Website and privacy policy |

## License

[MIT](LICENSE)
