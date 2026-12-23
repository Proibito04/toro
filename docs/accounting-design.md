# M8 proposal for business accounting

This proposal adds no runnable handler, migration, bank integration, tax computation or payment capability.

## Keep the records separate

Use a separate business ledger and archive namespace with their own access policy and backups. Reuse the scheduler, file verification and run history. Do not copy household bills, contact lists, private messages or household allocation rules into the ledger. An explicit business import would require an owner-selected business identity and a verified source. Quarantine ambiguous imports for review.

## Track issuance and payment independently

1. Archive the issued document under an immutable reference. Record the business identity, fiscal year, invoice series and number, counterparty reference, issue and due dates, currency, integer minor units, content hash and source. A changed document with the same identity needs review. Keep corrections and credit notes as linked records.
2. Record each actual receipt separately, including settlement date, amount, currency, source reference and import identity. An issued invoice alone never counts as cash received.
3. Propose allocations between receipts and invoices in the same business and currency. Allow multiple partial payments and a single payment covering several invoices. Show overpayments, unmatched items, conflicting references and disputed amounts for owner review. Keep reversals and the review history. A repeated import must leave the ledger unchanged.
4. Schedule a monthly draft statement for the business timezone. Show amounts issued and received in separate columns, opening and closing balances, unpaid invoices, unapplied receipts, corrections and source references. Reconcile each currency independently. Version the export with its cutoff and ledger revision so the owner can reproduce it after late entries. Keep private source documents out of the export.

## Deferred work

A future estimate would identify the reviewed ruleset, jurisdiction, applicable dates, effective version, authoritative source references, reviewer and input snapshot. Missing or superseded rules would require review. Bank access, tax calculations, filings and payments are outside this design's implementation scope.
