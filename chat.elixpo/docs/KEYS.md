# Keys and secrets

Local values go in `.env.local`. Production values are Worker secrets. Never commit either in plain text.

| Name | Where it comes from | Needed for |
|---|---|---|
| `POLLINATIONS_API_KEY` | [enter.pollinations.ai/keys](https://enter.pollinations.ai/keys). Allow text, image, video, audio, realtime, search and embedding models. For sandboxes also `account:machines` | Everything |
| `CLOUDINARY_CLOUD_NAME` | Cloudinary > Settings > API Keys | Files |
| `CLOUDINARY_API_KEY` | Same page | Files |
| `CLOUDINARY_API_SECRET` | Same page | Files |
| `NEXT_PUBLIC_ELIXPO_ACCOUNTS_BASE_URL` | `https://accounts.elixpo.com` | Sign-in |
| `NEXT_PUBLIC_ELIXPO_ACCOUNTS_CLIENT_ID` | Accounts > Dashboard > OAuth apps | Sign-in |
| `ELIXPO_OAUTH_CLIENT_SECRET` | Same app | Sign-in |
| `ELIXPO_ACCOUNTS_WEBHOOK_SECRET` | Accounts > Dashboard > Webhooks | Account deletion and updates |
| `ELIXPO_PAY_API_KEY` | Elixpo Pay > the `chat` product (`lix_pay_...`) | Checkout |
| `ELIXPO_PAY_WEBHOOK_SECRET` | Same product, webhook signing secret | Switching plans on and off |
| `ELIXPO_PAY_CREDITS_API_KEY` | Elixpo Pay > the `chat_credits` product | Buying extra credits |
| `ELIXPO_PAY_CREDITS_WEBHOOK_SECRET` | Same product, webhook signing secret | Adding bought credits |
| `MAILS_SIGNING_SECRET` | Elixpo Mails > the product | Welcome email |
| `MAILS_WELCOME_URL` | Trigger URL of the welcome template | Welcome email |
| `MAILS_TASK_URL` | Optional. Trigger URL of the task template | Email when a scheduled task is ready |
| `CLOUDINARY_OAUTH_CLIENT_ID` | Cloudinary > Settings > Developers > OAuth Apps | Personal Cloudinary |
| `CLOUDINARY_OAUTH_CLIENT_SECRET` | Same app | Personal Cloudinary |
| `CLOUDINARY_CONNECTION_ENCRYPTION_KEY` | `openssl rand -base64 32`. Do not reuse the one from blogs.elixpo | Personal Cloudinary |
| `CONNECTOR_ENCRYPTION_KEY` | `openssl rand -base64 32`. Without it, the Cloudinary connection key above is used | Connected apps |
| `LIXBLOGS_OAUTH_CLIENT_ID` | Optional, see [CONNECTORS.md](CONNECTORS.md) | LixBlogs sign-in instead of a pasted token |
| `CRON_SECRET` | `openssl rand -hex 32` | Refreshing the model list, scheduled tasks, cleaning up temporary chats and sandboxes, voice calls, code sessions, daily shows |
| `SANDBOXES` | `on` once the Pollinations key may rent sandboxes. See [CODE_SESSIONS.md](CODE_SESSIONS.md) | Running Python, code sessions |
| `SANDBOX_PYTHON_TEMPLATE`, `SANDBOX_CODE_TEMPLATE` | Optional. E2B template names, `code-interpreter-v1` when not set | Another sandbox image |
| `MODERATION_SECRET` | `openssl rand -hex 32`, see [PUBLISHING.md](PUBLISHING.md) | Reading reports and taking published pages down |
| `PUBLISHED_ORIGIN` | Optional, not a secret. A domain outside `elixpo.com`, see [PUBLISHING.md](PUBLISHING.md) | Running published apps on another site |

## Addresses to register

| Where | Address |
|---|---|
| Accounts OAuth app, redirect | `https://chat.elixpo.com/api/auth/callback` |
| Accounts webhook: `user.updated`, `user.deleted`, `app.revoked` | `https://chat.elixpo.com/api/webhooks/accounts` |
| Accounts OAuth app for LixBlogs, redirect | `https://chat.elixpo.com/api/connectors/callback` |
| Elixpo Pay webhook: `entitlement.updated` | `https://chat.elixpo.com/api/webhooks/pay` |
| Elixpo Pay webhook on `chat_credits`: `payment.captured` | `https://chat.elixpo.com/api/webhooks/pay?product=credits` |
| Cloudinary OAuth app, redirect | `https://chat.elixpo.com/api/integrations/cloudinary/callback` |

## Setting them

```bash
npx wrangler secret put POLLINATIONS_API_KEY    # asks for the value; repeat for each name
npx wrangler secret list                        # shows names only
```

`ELIXSEARCH_API_KEY` is no longer used. Remove it from the encrypted `.env`.
