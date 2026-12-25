# File storage

| File | Where it goes |
|---|---|
| Text and code files | D1, in `assets.text_content` |
| PDF, Word, Excel and PowerPoint files | The same place as images, as `raw` files. Their text and index are in D1 |
| Images, video, audio | Elixpo's Cloudinary, as `authenticated` files |
| Images, video, audio of someone who connected their own | Their Cloudinary, in `elixpo-chat/` |

- Browsers only ever see `/api/assets/<id>`. The route checks the owner or the share, then fetches the file. Stopping a share works at once because no Cloudinary link was given out.
- Files in Elixpo's account cannot be opened without a signature.
- Files in a connected account are `upload` files with a random name. We never hold that account's API secret, so we cannot sign links for it.
- Each row in `assets` records its own `storage` and `cloud_name`. Switching or disconnecting never breaks older files.
- When a connected account fails, saving fails with a message. It never falls back to Elixpo's account.
- Account deletion erases the person's folder in Elixpo's Cloudinary. Their own Cloudinary is left alone.

## Setup

1. Set `CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY` and `CLOUDINARY_API_SECRET` as Worker secrets.
2. In Cloudinary, open **Settings > Developers > OAuth Apps** and add an app, or add the redirect to the one blogs.elixpo uses:
   - Token authentication: client secret basic
   - Redirect URI: `https://chat.elixpo.com/api/integrations/cloudinary/callback`
   - Scopes: Upload, Asset Management, Offline Access
3. Set `CLOUDINARY_OAUTH_CLIENT_ID` and `CLOUDINARY_OAUTH_CLIENT_SECRET`.
4. Set `CLOUDINARY_CONNECTION_ENCRYPTION_KEY` to the output of `openssl rand -base64 32`. Use a different value from blogs.elixpo. Changing it later disconnects everyone.

The connection is hidden in Settings until steps 3 and 4 are done.

## Local development

`npm run mock` answers for Cloudinary as well as Pollinations. Point `CLOUDINARY_BASE_URL` at it to work without an account.
