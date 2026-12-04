// Calls the external payments provider.
const PAYMENTS_URL = 'https://api.example-payments.test/v1/charges';

async function charge(amount, currency) {
  const res = await fetch(PAYMENTS_URL, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${process.env.PAYMENTS_API_KEY}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ amount, currency }),
  });
  return res.json();
}

module.exports = { charge };
