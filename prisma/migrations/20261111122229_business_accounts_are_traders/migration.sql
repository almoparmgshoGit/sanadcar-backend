-- "الشركات والمؤسسات" (BUSINESS) accounts are shop owners: they get the TRADER role.
-- Individual accounts stay CUSTOMER. ADMIN accounts are never touched.
UPDATE "User" SET "role" = 'TRADER' WHERE "accountType" = 'BUSINESS' AND "role" = 'CUSTOMER';
