# Email templates

Five emails, made in [Elixpo Mails](https://mails.elixpo.com). The app triggers the welcome email. Elixpo Pay triggers the rest.

| File | Subject | Triggered by |
|---|---|---|
| `welcome.html` | `Welcome to Elixpo Chat` | This app, `MAILS_WELCOME_URL` |
| `receipt.html` | `Your {{product_name}} receipt: {{amount}}` | Pay, `payment.receipt` |
| `cancelled.html` | `{{product_name}} ends on {{period_end}}` | Pay, `subscription.cancelled` |
| `payment-failed.html` | `Your {{product_name}} renewal didn't go through` | Pay, `payment.failed` |
| `expired.html` | `Your {{product_name}} plan has ended` | Pay, `access.expired` |

## Setup

1. In Mails, add a sender and create the product **Elixpo Chat**. Copy its signing secret. It is shown once.
2. For each file: **Templates > New**, name it, switch to HTML, paste the file, and add the subject. In its settings, choose the product and turn on **Transactional**.
3. Add a webhook to each template and copy its trigger URL.
4. Welcome: set `MAILS_WELCOME_URL` to its URL and `MAILS_SIGNING_SECRET` to the product's secret.
5. The other four: in Elixpo Pay, open the `chat` product, then **Buyer emails · Elixpo Mails**. Paste the same secret and the four URLs, and send a test of each.

Mails adds the card, background and footer. The files hold only the content.
