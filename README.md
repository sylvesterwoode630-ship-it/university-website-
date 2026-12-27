# University website with card payment

1. Install Node.js 20.6 or newer.
2. Create a Paystack account and copy your TEST secret key.
3. Copy `.env.example` to `.env`; add the key and your fee in GHS.
4. Run `npm install`, then `npm start`, and open http://localhost:3000
5. Pay with a Paystack test card (listed in the Paystack docs).

Applications are saved in `data/`, uploaded results in `uploads/`.

## Going live
- Host on a server with HTTPS and persistent disk, and set BASE_URL to its address.
- In the Paystack dashboard set the webhook URL to https://your-domain/webhook
- Switch to the live secret key. Never commit `.env`.
- Add rate limiting, malware scanning of uploads, backups, a database and a protected staff page.

## International payments
- Paystack: ask Paystack to enable international cards on your account.
- PayPal: needs a business account that can receive and withdraw money. Add its sandbox keys to `.env` to test; switch PAYPAL_MODE to live with live keys.
