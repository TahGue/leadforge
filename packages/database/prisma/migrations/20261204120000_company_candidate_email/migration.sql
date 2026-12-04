-- A contact address stated by the source itself (e.g. an OpenStreetMap email tag) is staged
-- with the company record so normalization can attach it as a contact with evidence.
ALTER TABLE "CompanyCandidate" ADD COLUMN "email" TEXT;
