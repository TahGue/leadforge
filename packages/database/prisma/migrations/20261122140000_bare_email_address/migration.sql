-- Email addresses found in mailto links were stored as the link ("mailto:info@acme.se"),
-- some with surrounding whitespace or line breaks. Keep only the address; "normalized"
-- was already correct.
UPDATE "EmailAddress"
SET address = regexp_replace(address, '^\s*(mailto:)?\s*|\s+$', '', 'gi'), "updatedAt" = now()
WHERE address ~* '^\s*mailto:' OR address ~ '^\s|\s$';
