-- ---------------------------------------------------------------------------
-- Privacy-safe aggregates for the synthetic staging generator (issue #1051).
--
-- Run by an authorised operator against a read-only production replica:
--   psql -X -A -t -f scripts/synth/aggregates.sql "$PROD_REPLICA_URL" > aggregates.json
--
-- This script READS PHI columns of public.profiles. Per ADR-0003 it needs a PHI
-- reviewer sign-off before it is run; it is not part of the app's query paths.
--
-- Output: exactly one JSON document of counts (never individual rows).
--   * Every cell with fewer than :k patients is suppressed (dropped entirely).
--   * Total patient count is rounded to the nearest 100.
--   * Pairwise statistics are only published when both of their groups clear k.
-- Consumers must treat missing cells as unknown, not as zero.
-- ---------------------------------------------------------------------------

\set k 10

WITH base AS (
  SELECT
    p.blood_group::text AS blood_group,
    p.genotype::text AS genotype,
    coalesce(p.language, 'unknown') AS language,
    CASE WHEN p.date_of_birth IS NULL THEN NULL
         ELSE least(floor(extract(year FROM age(current_date, p.date_of_birth)) / 10), 9)::int
    END AS age_decade,
    least(cardinality(p.allergies), 4) AS allergy_count,
    least(jsonb_array_length(p.emergency_contacts), 3) AS contact_count,
    cardinality(p.chronic_conditions) > 0 AS has_chronic,
    cardinality(p.medications) > 0 AS has_medication,
    cardinality(p.allergies) > 0 AS has_allergy
  FROM public.profiles p
),
cells AS (
  SELECT 'blood_group' AS dim, blood_group AS key, count(*) AS n FROM base GROUP BY blood_group
  UNION ALL SELECT 'genotype', genotype, count(*) FROM base GROUP BY genotype
  UNION ALL SELECT 'language', language, count(*) FROM base GROUP BY language
  UNION ALL SELECT 'age_decade', age_decade::text, count(*) FROM base WHERE age_decade IS NOT NULL GROUP BY age_decade
  UNION ALL SELECT 'allergy_count', allergy_count::text, count(*) FROM base GROUP BY allergy_count
  UNION ALL SELECT 'emergency_contacts', contact_count::text, count(*) FROM base GROUP BY contact_count
),
kept_cells AS (
  SELECT dim, key, n FROM cells WHERE n >= :k
),
dims AS (
  SELECT dim, jsonb_object_agg(key, n) AS counts
  FROM kept_cells
  GROUP BY dim
),
-- Pairwise: chronic-condition prevalence split by whether the patient has any allergy.
pair_chronic AS (
  SELECT has_allergy, count(*) AS n, count(*) FILTER (WHERE has_chronic) AS with_chronic
  FROM base
  GROUP BY has_allergy
),
medication AS (
  SELECT count(*) AS n, count(*) FILTER (WHERE has_medication) AS with_medication FROM base
)
SELECT jsonb_pretty(jsonb_build_object(
  'k', :k,
  'total_rounded', (SELECT round((count(*))::numeric, -2) FROM base),
  'dims', coalesce((SELECT jsonb_object_agg(dim, counts) FROM dims), '{}'::jsonb),
  'chronic_given_allergy', coalesce((
    SELECT jsonb_object_agg(
      CASE WHEN has_allergy THEN 'allergy' ELSE 'no_allergy' END,
      jsonb_build_object('n', n, 'with_chronic', with_chronic)
    )
    FROM pair_chronic
    WHERE n >= :k
  ), '{}'::jsonb),
  'medication', (SELECT CASE WHEN n >= :k
                             THEN jsonb_build_object('n', n, 'with_medication', with_medication)
                             ELSE NULL END
                 FROM medication)
));
