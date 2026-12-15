"""Account-scoped references, including legacy Quick and Extended enrollments."""

MAX_SECONDS = 36
STYLES = frozenset(("opening", "walkthrough", "explain", "highlight", "technical", "wrapup",
                    "calm", "casual", "upbeat", "curious", "serious", "story"))


def initialize(db):
    db.execute("""CREATE TABLE IF NOT EXISTS reference_styles (
        id TEXT NOT NULL, style TEXT NOT NULL, transcript TEXT NOT NULL,
        prompt BLOB NOT NULL, wav BLOB NOT NULL, PRIMARY KEY (id, style)
    )""")
    db.execute("""CREATE TABLE IF NOT EXISTS active_reference_styles (
        id TEXT PRIMARY KEY, style TEXT NOT NULL,
        FOREIGN KEY (id, style) REFERENCES reference_styles(id, style) ON DELETE CASCADE
    )""")
    db.execute("""CREATE TABLE IF NOT EXISTS guided_profiles (
        id TEXT PRIMARY KEY, transcript TEXT NOT NULL, prompt BLOB NOT NULL
    )""")
    db.execute("""CREATE TABLE IF NOT EXISTS guided_drafts (
        id TEXT PRIMARY KEY, token TEXT NOT NULL, expires INTEGER NOT NULL,
        transcript TEXT NOT NULL, prompt BLOB NOT NULL
    )""")

    # Upgrade any persistent comparison-build database once. Only a saved,
    # active combination becomes the guided voice. Drafts and inactive derived
    # prompts are removed under the store's secure_delete setting.
    retired = {name for (name,) in db.execute("""SELECT name FROM sqlite_master
        WHERE type = 'table' AND name IN ('combined_references', 'reference_candidates')""")}
    if "combined_references" in retired:
        db.execute("""INSERT INTO guided_profiles (id, transcript, prompt)
            SELECT id, transcript, prompt FROM combined_references WHERE active = 1
            ON CONFLICT(id) DO NOTHING""")
        db.execute("DROP TABLE combined_references")
    if "reference_candidates" in retired:
        db.execute("DROP TABLE reference_candidates")


def active_prompt(db, profile_id):
    return db.execute("""SELECT transcript, prompt, priority = 0 AS combined FROM (
        SELECT transcript, prompt, 0 AS priority FROM guided_profiles WHERE id = ?
        UNION ALL SELECT transcript, prompt, 1 FROM reference_styles
        JOIN active_reference_styles USING (id, style) WHERE id = ?
        UNION ALL SELECT transcript, prompt, 2 FROM profiles WHERE id = ?
        ) ORDER BY priority LIMIT 1
    """, (profile_id, profile_id, profile_id)).fetchone()


def collection(db, profile_id):
    quick = db.execute("SELECT 1 FROM profiles WHERE id = ?", (profile_id,)).fetchone() is not None
    active = db.execute("SELECT style FROM active_reference_styles WHERE id = ?", (profile_id,)).fetchone()
    styles = db.execute("SELECT style FROM reference_styles WHERE id = ? ORDER BY style", (profile_id,))
    guided = db.execute("SELECT 1 FROM guided_profiles WHERE id = ?", (profile_id,)).fetchone()
    return dict(quick=quick, active="guided" if guided else active[0] if active else "quick" if quick else None,
                styles=[style for (style,) in styles])


def select(db, profile_id, style):
    if style == "quick":
        if db.execute("SELECT 1 FROM profiles WHERE id = ?", (profile_id,)).fetchone() is None:
            return False
        db.execute("DELETE FROM active_reference_styles WHERE id = ?", (profile_id,))
    else:
        if db.execute("SELECT 1 FROM reference_styles WHERE id = ? AND style = ?", (profile_id, style)).fetchone() is None:
            return False
        db.execute("""INSERT INTO active_reference_styles VALUES (?, ?)
            ON CONFLICT(id) DO UPDATE SET style=excluded.style""", (profile_id, style))
    db.execute("DELETE FROM guided_profiles WHERE id = ?", (profile_id,))
    return True
