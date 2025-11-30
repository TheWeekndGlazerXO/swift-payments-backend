import express from "express";
import crypto from "crypto";
import fetch from "node-fetch";

const app = express();

// Needed to read raw webhook body
app.use(
  express.json({
    verify: (req, res, buf) => {
      req.rawBody = buf;
    },
  })
);

// ENV KEYS (from Render)
const PAYSTACK_SECRET = process.env.PAYSTACK_SECRET;
const SUPABASE_URL = "https://jduumpdgipvanpylnbdb.supabase.co";
const SERVICE_ROLE = process.env.SUPABASE_SERVICE_ROLE;

/* ==========================================================
   1️⃣ VERIFY PAYSTACK SIGNATURE
========================================================== */
function verifySignature(req) {
  const hash = crypto
    .createHmac("sha512", PAYSTACK_SECRET)
    .update(req.rawBody)
    .digest("hex");

  return hash === req.headers["x-paystack-signature"];
}

/* ==========================================================
   2️⃣ PAYMENT INITIALIZATION: /create-payment
========================================================== */
app.post("/create-payment", async (req, res) => {
  const { email, amount, metadata } = req.body;

  const response = await fetch(
    "https://api.paystack.co/transaction/initialize",
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${PAYSTACK_SECRET}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        email,
        amount: amount * 100, // Paystack requires kobo
        currency: "ZMW",
        metadata,
      }),
    }
  );

  const data = await response.json();
  res.json(data);
});

/* ==========================================================
   3️⃣ PAYSTACK WEBHOOK: /paystack/webhook
========================================================== */
app.post("/paystack/webhook", async (req, res) => {
  if (!verifySignature(req)) {
    return res.status(401).send("Invalid signature");
  }

  const event = req.body;

  if (event.event !== "charge.success") {
    return res.sendStatus(200);
  }

  const metadata = event.data.metadata || {};
  const seller_id = metadata.seller_id;
  const order_id = metadata.order_id;
  const product_id = metadata.product_id;
  const purchase_type = metadata.type; // order | subscription | boost
  const base_amount = Number(metadata.base_amount);

  /* ---------------------------------------------------------
     COMMISSION RATE CALC
  --------------------------------------------------------- */
  function getRate(amount) {
    if (amount <= 100) return 0.10;
    if (amount <= 300) return 0.12;
    if (amount <= 500) return 0.14;
    if (amount <= 1000) return 0.12;
    return 0.08;
  }

  const commission_rate = getRate(base_amount);
  const swift_tax = base_amount * commission_rate;
  const seller_earnings = base_amount - swift_tax;

  /* ---------------------------------------------------------
     RECORD SELLER EARNINGS
  --------------------------------------------------------- */
  await fetch(`${SUPABASE_URL}/rest/v1/transactions`, {
    method: "POST",
    headers: {
      apikey: SERVICE_ROLE,
      Authorization: `Bearer ${SERVICE_ROLE}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      seller_id,
      amount: seller_earnings,
      type: "sale",
    }),
  });

  /* ---------------------------------------------------------
     RECORD SWIFT TAX (YOUR REVENUE)
  --------------------------------------------------------- */
  await fetch(`${SUPABASE_URL}/rest/v1/transactions`, {
    method: "POST",
    headers: {
      apikey: SERVICE_ROLE,
      Authorization: `Bearer ${SERVICE_ROLE}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      seller_id,
      amount: swift_tax,
      type: "swift_fee",
    }),
  });

  /* ==========================================================
     HANDLE THE TYPE OF PAYMENT
  =========================================================== */

  /* ---------------------------------------------------------
     🟦 1) NORMAL PRODUCT ORDER PAYMENT
  --------------------------------------------------------- */
  if (purchase_type === "order") {
    await fetch(`${SUPABASE_URL}/rest/v1/orders?id=eq.${order_id}`, {
      method: "PATCH",
      headers: {
        apikey: SERVICE_ROLE,
        Authorization: `Bearer ${SERVICE_ROLE}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ status: "paid" }),
    });
  }

  /* ---------------------------------------------------------
     ⭐ 2) SELLER SUBSCRIPTION ACTIVATION
  --------------------------------------------------------- */
  if (purchase_type === "subscription") {
    await fetch(`${SUPABASE_URL}/rest/v1/seller_subscriptions`, {
      method: "POST",
      headers: {
        apikey: SERVICE_ROLE,
        Authorization: `Bearer ${SERVICE_ROLE}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        seller_id,
        tier: metadata.tier,
        expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
      }),
    });
  }

  /* ---------------------------------------------------------
     🚀 3) PRODUCT BOOST ACTIVATION
  --------------------------------------------------------- */
  if (purchase_type === "boost") {
    await fetch(`${SUPABASE_URL}/rest/v1/product_boosts`, {
      method: "POST",
      headers: {
        apikey: SERVICE_ROLE,
        Authorization: `Bearer ${SERVICE_ROLE}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        product_id,
        seller_id,
        boost_type: metadata.boost_type,
        expires_at: new Date(Date.now() + metadata.days * 86400000),
      }),
    });
  }

  return res.sendStatus(200);
});

/* ==========================================================
   4️⃣ SELLER REQUEST PAYOUT
========================================================== */
app.post("/request-payout", async (req, res) => {
  const { seller_id } = req.body;

  // get balance from Supabase RPC
  const balRes = await fetch(`${SUPABASE_URL}/rest/v1/rpc/get_seller_balance`, {
    method: "POST",
    headers: {
      apikey: SERVICE_ROLE,
      Authorization: `Bearer ${SERVICE_ROLE}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ seller_id }),
  });

  const balance = await balRes.json();

  if (!balance || balance <= 0) {
    return res.json({ error: "No available balance" });
  }

  // insert payout row
  await fetch(`${SUPABASE_URL}/rest/v1/payouts`, {
    method: "POST",
    headers: {
      apikey: SERVICE_ROLE,
      Authorization: `Bearer ${SERVICE_ROLE}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      seller_id,
      amount: balance,
      status: "pending",
    }),
  });

  return res.json({ success: true });
});

/* ==========================================================
   5️⃣ SERVER LISTEN
========================================================== */
app.listen(3000, () => console.log("💰 Payment server running on port 3000"));
await fetch(`${process.env.SUPABASE_URL}/rest/v1/notifications`, {
  method: "POST",
  headers: {
    "apikey": process.env.SUPABASE_SERVICE_ROLE,
    "Authorization": `Bearer ${process.env.SUPABASE_SERVICE_ROLE}`,
    "Content-Type": "application/json"
  },
  body: JSON.stringify({
    type: "order",
    message: `Order paid by ${event.data.customer.email}`
  })
});
