-- Rain map relay (rain-map-v1 §2): the last usable answer naming CWA's four maps, and when CWA was last asked.
CREATE TABLE rain_map (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  body TEXT NOT NULL,
  checked_at INTEGER NOT NULL
);
