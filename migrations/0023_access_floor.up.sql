-- The updates.seq where the note's log stood when the access began. The default only passes
-- NOT NULL until the trigger fills it. It is the maximum seq so that a finder whose row the
-- trigger misses sees no history, not text deleted before their access.
ALTER TABLE note_access ADD COLUMN first_seq INTEGER NOT NULL DEFAULT 9223372036854775807;

UPDATE note_access SET first_seq = coalesce(
    (SELECT MAX(u.seq) FROM updates u
     WHERE u.note_id = note_access.note_id AND u.ts <= note_access.at), 0);

-- Keep this in a trigger and not in grant, because during a blue/green deploy the old release's
-- INSERT names no first_seq. If the note has no log rows yet, every row is logged after the
-- grant, so its floor is 0.
CREATE TRIGGER note_access_first_seq AFTER INSERT ON note_access BEGIN
    UPDATE note_access
    SET first_seq = coalesce((SELECT MAX(seq) FROM updates WHERE note_id = new.note_id), 0)
    WHERE note_id = new.note_id AND user_id = new.user_id;
END;
