-- Trip plan weather relay (weather-relay-v1 §3): one sliced CWA envelope per point and the last check of the source.
CREATE TABLE weather_points (
  point_id TEXT PRIMARY KEY,
  etag TEXT NOT NULL,
  body TEXT NOT NULL
);

CREATE TABLE weather_source (
  dataset TEXT PRIMARY KEY,
  etag TEXT NOT NULL,
  checked_at INTEGER NOT NULL
);
