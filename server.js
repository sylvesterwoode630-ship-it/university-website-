const express = require("express");
const multer = require("multer");
const crypto = require("crypto");
const fs = require("fs/promises");
const path = require("path");

const { PAYSTACK_SECRET_KEY: KEY, BASE_URL = "http://localhost:3000", PORT = 3000 } = process.env;
const FEE = Math.round(Number(process.env.APPLICATION_FEE_GHS) * 100); // pesewas
if (!KEY || !(FEE > 0)) throw new Error("Set PAYSTACK_SECRET_KEY and APPLICATION_FEE_GHS in .env");

// PayPal is optional: it switches on only when all its settings are present.
const { PAYPAL_CLIENT_ID: PP_ID, PAYPAL_SECRET: PP_SECRET, PAYPAL_MODE } = process.env;
const USD = Number(process.env.APPLICATION_FEE_USD).toFixed(2);
const paypalOn = Boolean(PP_ID && PP_SECRET && Number(USD) > 0);
const PP_API = PAYPAL_MODE === "live" ? "https://api-m.paypal.com" : "https://api-m.sandbox.paypal.com";

async function paypal(url, body) {
  const auth = await fetch(PP_API + "/v1/oauth2/token", {
    method: "POST",
    headers: { Authorization: "Basic " + Buffer.from(`${PP_ID}:${PP_SECRET}`).toString("base64") },
    body: new URLSearchParams({ grant_type: "client_credentials" }),
    signal: AbortSignal.timeout(15000)
  });
  if (!auth.ok) throw new Error("PayPal sign-in failed");
  const { access_token } = await auth.json();
  const res = await fetch(PP_API + url, {
    method: "POST",
    headers: { Authorization: `Bearer ${access_token}`, "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(15000)
  });
  const json = await res.json();
  if (!res.ok) throw new Error(json.message || "PayPal error");
  return json;
}

const DATA = path.join(__dirname, "data"), UPLOADS = path.join(__dirname, "uploads");
for (const dir of [DATA, UPLOADS]) require("fs").mkdirSync(dir, { recursive: true });

const file = ref => path.join(DATA, `${ref}.json`);
const save = record => fs.writeFile(file(record.reference), JSON.stringify(record, null, 2));
const validRef = ref => /^CU-[a-f0-9]{16}$/.test(ref);
const TYPES = { "application/pdf": ".pdf", "image/jpeg": ".jpg", "image/png": ".png" };

const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOADS,
    filename: (req, f, cb) => cb(null, crypto.randomUUID() + TYPES[f.mimetype])
  }),
  limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 20, fieldSize: 10000 },
  fileFilter: (req, f, cb) => cb(null, Object.hasOwn(TYPES, f.mimetype))
});

async function paystack(url, body) {
  const res = await fetch("https://api.paystack.co" + url, {
    method: body ? "POST" : "GET",
    headers: { Authorization: `Bearer ${KEY}`, "Content-Type": "application/json" },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(15000)
  });
  const json = await res.json();
  if (!res.ok || !json.status) throw new Error(json.message || "Paystack error");
  return json.data;
}

// Ask Paystack directly; never trust the browser about payment.
async function confirmPayment(reference) {
  if (!validRef(reference)) return false;
  let record;
  try { record = JSON.parse(await fs.readFile(file(reference), "utf8")); } catch { return false; }
  if (record.status === "paid") return true;
  if (record.method === "paypal") {
    const order = await paypal(`/v2/checkout/orders/${record.orderId}/capture`);
    const capture = order.purchase_units?.[0]?.payments?.captures?.[0];
    if (capture?.status !== "COMPLETED" || capture.amount.value !== record.usd || capture.amount.currency_code !== "USD") return false;
    await save({ ...record, status: "paid", paidAt: capture.create_time, captureId: capture.id });
    return true;
  }
  const tx = await paystack(`/transaction/verify/${reference}`);
  if (tx.status !== "success" || tx.amount !== record.amount || tx.currency !== "GHS") return false;
  await save({ ...record, status: "paid", paidAt: tx.paid_at });
  return true;
}

const app = express();

app.post("/webhook", express.raw({ type: "application/json" }), async (req, res) => {
  const expected = Buffer.from(crypto.createHmac("sha512", KEY).update(req.body).digest("hex"));
  const given = Buffer.from(req.get("x-paystack-signature") || "");
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return res.sendStatus(401);
  const event = JSON.parse(req.body);
  if (event.event === "charge.success") await confirmPayment(event.data.reference);
  res.sendStatus(200);
});

app.use(express.static(path.join(__dirname, "public")));
app.get("/api/fee", (req, res) => res.json({ fee: FEE / 100, usd: paypalOn ? USD : null }));

app.post("/api/applications", upload.single("results"), async (req, res) => {
  const required = ["first_name", "last_name", "dob", "email", "phone", "nationality", "address",
    "last_school", "year_completed", "grades", "programme", "consent"];
  const body = req.body || {};
  const missing = required.some(k => typeof body[k] !== "string" || !body[k].trim());
  if (missing || !req.file || !/^\S+@\S+\.\S+$/.test(body.email)) {
    if (req.file) await fs.unlink(req.file.path);
    return res.status(400).json({ error: "Complete every field and upload a PDF, JPG or PNG." });
  }
  const method = body.method === "paypal" && paypalOn ? "paypal" : "paystack";
  const reference = "CU-" + crypto.randomBytes(8).toString("hex");
  const record = { reference, status: "awaiting_payment", amount: FEE, createdAt: new Date().toISOString(),
    applicant: body, resultsFile: req.file.filename, method, usd: USD };
  await save(record);
  if (method === "paypal") {
    const order = await paypal("/v2/checkout/orders", {
      intent: "CAPTURE",
      purchase_units: [{ reference_id: reference, amount: { currency_code: "USD", value: USD } }],
      payment_source: { paypal: { experience_context: {
        user_action: "PAY_NOW",
        return_url: `${BASE_URL}/payment/callback?reference=${reference}`,
        cancel_url: `${BASE_URL}/#apply`
      } } }
    });
    await save({ ...record, orderId: order.id });
    return res.json({ payment_url: order.links.find(l => l.rel === "payer-action").href });
  }
  const tx = await paystack("/transaction/initialize", {
    email: body.email, amount: FEE, currency: "GHS", reference,
    channels: ["card", "mobile_money"], callback_url: `${BASE_URL}/payment/callback`
  });
  res.json({ payment_url: tx.authorization_url });
});

app.get("/payment/callback", async (req, res) => {
  const reference = String(req.query.reference || "");
  const paid = await confirmPayment(reference);
  res.send(`<meta name="viewport" content="width=device-width,initial-scale=1"><body style="font-family:sans-serif;padding:2rem">
<h1>${paid ? "Payment received" : "Payment not confirmed"}</h1>
<p>${paid ? `Your application is complete. Reference: ${reference}` : "If money left your account, contact admissions before paying again."}</p>
<a href="/">Back to the website</a>`);
});

app.use((err, req, res, next) => {
  console.error(err.message);
  res.status(err instanceof multer.MulterError ? 400 : 500)
    .json({ error: err instanceof multer.MulterError ? "Upload too large or invalid (5 MB limit)." : "Something went wrong. Please try again." });
});

app.listen(PORT, () => console.log(`Running on ${BASE_URL}`));
