-- Who set a suspension: an admin's email, or 'okta-scim'. SCIM lifts only its own.
ALTER TABLE "users" ADD COLUMN "suspendedBy" TEXT;
