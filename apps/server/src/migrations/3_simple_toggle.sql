-- Flags are a simple toggle: on serves everyone, or only targeted users/segments when any are set.
UPDATE flags SET rollout_percentage = CASE
  WHEN (users IS NOT NULL AND users NOT IN ('', '[]'))
    OR (segments IS NOT NULL AND segments NOT IN ('', '[]'))
  THEN 0 ELSE 100 END;
