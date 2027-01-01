WITH receipts AS (
  SELECT currency, coalesce(pay_amount, amount) AS received,
         (paid_at AT TIME ZONE 'UTC')::date AS day
  FROM invoices WHERE status = 'paid'
)
SELECT json_build_object(
  'asOf', now(),
  'balances', (SELECT json_object_agg(currency, total) FROM (
    SELECT currency, sum(received)::text AS total FROM receipts GROUP BY currency
  ) t),
  'daily', (SELECT json_agg(t ORDER BY day, currency) FROM (
    SELECT day, currency, sum(received)::text AS total FROM receipts
    WHERE day >= (now() AT TIME ZONE 'UTC')::date - 29 GROUP BY day, currency
  ) t),
  'rows', (SELECT json_agg(t ORDER BY created_at DESC, id DESC) FROM (
    SELECT * FROM invoices WHERE ($2::text IS NULL OR status = $2) ORDER BY created_at DESC, id DESC LIMIT 100 OFFSET $1
  ) t),
  'count', (SELECT count(*) FROM invoices WHERE ($2::text IS NULL OR status = $2))
) AS report
