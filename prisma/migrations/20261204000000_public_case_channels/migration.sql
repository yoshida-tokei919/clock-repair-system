BEGIN;

CREATE TYPE "PublicCaseImageAudience" AS ENUM ('B2B', 'B2C');

ALTER TABLE "PublicCase"
    ADD COLUMN "b2bDraft" JSONB,
    ADD COLUMN "b2cDraft" JSONB,
    ADD COLUMN "b2bPublished" JSONB,
    ADD COLUMN "b2cPublished" JSONB;

ALTER TABLE "PublicCaseImage"
    ADD COLUMN "audience" "PublicCaseImageAudience",
    ADD COLUMN "sourceRepairPhotoId" INTEGER;

-- PublicCase is served through the application's channel-specific projections.
-- Keep the Prisma connection's existing owner or privileged access.
ALTER TABLE public."PublicCase" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."PublicCaseImage" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."PublicCaseWorkItem" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."PublicCasePartItem" ENABLE ROW LEVEL SECURITY;
ALTER TABLE public."PublicCaseWarning" ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON TABLE public."PublicCase", public."PublicCaseImage",
    public."PublicCaseWorkItem", public."PublicCasePartItem", public."PublicCaseWarning" FROM PUBLIC;
REVOKE ALL ON SEQUENCE public."PublicCase_id_seq", public."PublicCaseImage_id_seq",
    public."PublicCaseWorkItem_id_seq", public."PublicCasePartItem_id_seq", public."PublicCaseWarning_id_seq" FROM PUBLIC;

DO $$
DECLARE
    api_role text;
BEGIN
    FOR api_role IN SELECT rolname FROM pg_roles WHERE rolname IN ('anon', 'authenticated', 'service_role')
    LOOP
        EXECUTE format(
            'REVOKE ALL ON TABLE public."PublicCase", public."PublicCaseImage",
             public."PublicCaseWorkItem", public."PublicCasePartItem", public."PublicCaseWarning" FROM %I',
            api_role
        );
        EXECUTE format(
            'REVOKE ALL ON SEQUENCE public."PublicCase_id_seq", public."PublicCaseImage_id_seq",
             public."PublicCaseWorkItem_id_seq", public."PublicCasePartItem_id_seq", public."PublicCaseWarning_id_seq" FROM %I',
            api_role
        );
    END LOOP;
END $$;

COMMIT;
