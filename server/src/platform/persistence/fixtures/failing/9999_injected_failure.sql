-- Regression fixture only: a migration failure must roll back DDL and its marker.
CREATE TABLE must_roll_back(id text PRIMARY KEY);
SELECT 1 / 0;
