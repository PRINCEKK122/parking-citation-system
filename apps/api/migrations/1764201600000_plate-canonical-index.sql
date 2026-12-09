-- Up Migration

-- Fold characters that are easily misread for each other (0/O/Q/D, 1/I/L, 5/S, 8/B, 2/Z, 6/G,
-- U/V) to one form, so a misread plate finds its candidate even when trigram similarity is low.
-- Keep in step with CONFUSABLE_GROUPS in apps/api/src/lookup/distance.ts.
CREATE FUNCTION canonical_plate(p text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  RETURN translate(p, 'OQDILSBZGU', '000115826V');

CREATE INDEX vehicles_plate_canonical ON vehicles (plate_state, canonical_plate(plate_norm));

-- Down Migration

DROP INDEX IF EXISTS vehicles_plate_canonical;
DROP FUNCTION IF EXISTS canonical_plate(text);
