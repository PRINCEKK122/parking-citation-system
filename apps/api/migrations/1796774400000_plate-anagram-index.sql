-- Up Migration

-- Near-match candidates for swapped characters (evaluation M1: a swap on a short plate breaks
-- most trigrams, so trigram similarity alone missed 42% of swaps). A swap keeps the multiset of
-- characters, so plates with the same sorted characters are candidates. Sorting the folded form
-- (canonical_plate) also catches a swap combined with a misread. Byte order ("C" collation) keeps
-- the key independent of the database's collation.
CREATE FUNCTION plate_anagram_key(p text) RETURNS text
  LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
  RETURN (
    SELECT string_agg(c, '' ORDER BY c COLLATE "C")
    FROM regexp_split_to_table(canonical_plate(p), '') AS c
  );

CREATE INDEX vehicles_plate_anagram ON vehicles (plate_state, plate_anagram_key(plate_norm));

-- Down Migration

DROP INDEX IF EXISTS vehicles_plate_anagram;
DROP FUNCTION IF EXISTS plate_anagram_key(text);
