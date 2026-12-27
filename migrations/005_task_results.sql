-- Verified intermediate task results, keyed by input digest, so a repair re-runs only changed inputs and dependants.
CREATE TABLE task_results(
 task TEXT PRIMARY KEY REFERENCES tasks(id), input_digest TEXT NOT NULL, result_digest TEXT NOT NULL,
 files TEXT NOT NULL CHECK(json_valid(files)), created_ms INTEGER NOT NULL) STRICT;
