import json, math, sqlite3, time
from contextlib import contextmanager

class FaceStore:
    def __init__(self, db_path):
        self.db_path = str(db_path)
        self._init()

    @contextmanager
    def connect(self):
        con = sqlite3.connect(self.db_path)
        con.row_factory = sqlite3.Row
        try:
            with con:
                yield con
        finally:
            con.close()

    def _init(self):
        with self.connect() as con:
            con.execute('''
            CREATE TABLE IF NOT EXISTS face_samples (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                profile TEXT NOT NULL,
                vector TEXT NOT NULL,
                created_at TEXT NOT NULL
            )
            ''')
            con.execute("CREATE INDEX IF NOT EXISTS face_samples_profile_idx ON face_samples(profile)")

    def _normalize(self, vector):
        if not vector or any(not math.isfinite(float(x)) for x in vector):
            raise ValueError('Face vectors must contain finite values.')
        norm = math.sqrt(sum(float(x) * float(x) for x in vector))
        if norm == 0:
            raise ValueError('Face vectors must not be empty or zero.')
        return [float(x) / norm for x in vector]

    def enroll(self, profile, vectors, replace=False):
        name = ' '.join(str(profile).split()).strip() or 'owner'
        clean = []
        for v in vectors:
            if isinstance(v, list) and len(v) >= 64:
                try:
                    clean.append(self._normalize([float(x) for x in v]))
                except (TypeError, ValueError, OverflowError):
                    continue
        if not clean:
            raise ValueError('No valid face vectors provided.')
        now = time.strftime('%Y-%m-%dT%H:%M:%SZ', time.gmtime())
        with self.connect() as con:
            if replace:
                con.execute('DELETE FROM face_samples WHERE profile = ?', (name,))
            for vec in clean:
                con.execute('INSERT INTO face_samples(profile, vector, created_at) VALUES (?,?,?)', (name, json.dumps(vec), now))
            count = con.execute('SELECT COUNT(*) FROM face_samples WHERE profile = ?', (name,)).fetchone()[0]
        return {'profile': name, 'saved': len(clean), 'totalSamples': int(count)}

    def status(self, profile='owner'):
        name = ' '.join(str(profile).split()).strip() or 'owner'
        with self.connect() as con:
            row = con.execute('SELECT COUNT(*) as c, MAX(created_at) as last_at FROM face_samples WHERE profile=?', (name,)).fetchone()
            total = con.execute('SELECT COUNT(*) FROM face_samples').fetchone()[0]
        return {'profile': name, 'samples': int(row['c'] or 0), 'lastEnrolledAt': row['last_at'], 'totalSamples': int(total or 0)}

    def clear(self, profile='owner'):
        name = ' '.join(str(profile).split()).strip() or 'owner'
        with self.connect() as con:
            cur = con.execute('DELETE FROM face_samples WHERE profile=?', (name,))
            deleted = cur.rowcount
        return {'profile': name, 'cleared': True, 'deleted': int(deleted or 0)}

    def authenticate(self, vector, profile='owner', threshold=0.82):
        name = ' '.join(str(profile).split()).strip() or 'owner'
        if not isinstance(vector, list) or len(vector) < 64:
            raise ValueError('No valid face vector provided.')
        try:
            probe = self._normalize([float(x) for x in vector])
        except (TypeError, ValueError, OverflowError) as exc:
            raise ValueError('No valid face vector provided.') from exc
        with self.connect() as con:
            rows = con.execute('SELECT vector FROM face_samples WHERE profile=?', (name,)).fetchall()
        if not rows:
            return {'ok': False, 'authenticated': False, 'profile': name, 'reason': 'no_enrollment', 'score': 0.0, 'threshold': float(threshold)}
        best = -1.0
        for row in rows:
            try:
                ref = json.loads(row['vector'])
                if not isinstance(ref, list) or len(ref) != len(probe):
                    continue
                ref = self._normalize(ref)
            except (TypeError, ValueError, json.JSONDecodeError):
                continue
            score = sum(a*b for a,b in zip(probe, ref))
            if score > best:
                best = score
        auth = best >= float(threshold)
        return {'ok': True, 'authenticated': bool(auth), 'profile': name, 'score': round(best, 4), 'threshold': float(threshold), 'reason': 'match' if auth else 'low_similarity'}
