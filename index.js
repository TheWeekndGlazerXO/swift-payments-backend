import express from "express";
import fetch from "node-fetch";

const app = express();
app.use(express.json());

// Paystack secret key stored safely in Render
const PAYSTACK_KEY = process.env.PAYSTACK_SECRET;

app.post("/create-payment", async (req, res) => {
  const { email, amount } = req.body;

  const response = await fetch("https://api.paystack.co/transaction/initialize", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${PAYSTACK_KEY}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      email,
      amount: amount * 100,
      currency: "ZAR"
    })
  });

  const data = await response.json();
  res.json(data);
});

app.listen(3000, () => console.log("Payment server live"));
