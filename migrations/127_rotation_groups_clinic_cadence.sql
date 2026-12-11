-- 127_clinic_cadence_dates_days.sql
-- Clinic cadence + dates and days per clinic group (Deepika, 2026-12-10).
-- Clinic cadence: a clinic group rotates in clinic every Nth week
-- (e.g. a group of 3 PGY-1 residents in clinic every 5th week —
-- weeks 5, 10, 15, 20, ... — other rotations in between). The cadence
-- is a setting on the clinic group; autofill places the group's clinic
-- weeks exactly on that cadence. Clinic has NO min or max — its weeks
-- come only from the cadence.
-- Dates and days of week per group (Deepika, 2026-12-10): for each
-- group, give the rotation like dates and which days of the week to
-- select — a date range (from-to) and the days of the week the group
-- does that rotation (e.g. Mon, Wed, Fri). Autofill only places the
-- group's rotation on the selected days inside the selected dates,
-- and never outside them. (Rotation groups for cyclical rotations
-- were REMOVED — Deepika, 2026-12-10: "3 is not needed". Groups
-- exist only for clinic.)
-- Clinic cadence: every Nth week the group is in clinic (NULL = no
-- fixed cadence — clinic weeks are spread evenly as before).
ALTER TABLE clinic_groups ADD COLUMN IF NOT EXISTS cadence_weeks integer;
-- Date range for the group (NULL = no date limits).
ALTER TABLE clinic_groups ADD COLUMN IF NOT EXISTS start_date date;
ALTER TABLE clinic_groups ADD COLUMN IF NOT EXISTS end_date date;
-- Days of the week the group does clinic (JSON array of 0-6, 0 = Sunday;
-- NULL = every day of the week).
ALTER TABLE clinic_groups ADD COLUMN IF NOT EXISTS days_json jsonb;
