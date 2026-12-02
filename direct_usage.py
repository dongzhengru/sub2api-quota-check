import math
import sqlite3
from datetime import date, datetime, time as dt_time, timedelta, timezone
from pathlib import Path
from zoneinfo import ZoneInfo

DIRECT_USER_ID = 0
DIRECT_USER_LABEL = '账号直登（估算）'
MAX_INTERVAL_SECONDS = 86400
RESET_TIME_TOLERANCE_SECONDS = 1800
MIN_CALIBRATION_BLOCK_PERCENT = 2.0
FALLBACK_CALIBRATION_BLOCK_PERCENT = 0.5
MIN_WINDOW_FLOOR_PERCENT = 5.0
SATURATION_PERCENT = 99.5
CREDIT_WIPEOUT_MIN_BALANCE = 10.0
PARTIAL_COVERAGE_GRACE_SECONDS = 600
RETENTION_DAYS = 400


def _parse_iso(value):
    if not isinstance(value, str) or not value:
        return None
    try:
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
    except ValueError:
        return None
    return parsed if parsed.tzinfo is not None else None


def _finite_nonneg(value):
    if isinstance(value, bool) or value is None:
        return None
    try:
        num = float(value)
    except (TypeError, ValueError):
        return None
    return num if math.isfinite(num) and num >= 0 else None


def _percentile(sorted_values, p):
    if not sorted_values:
        return None
    if len(sorted_values) == 1:
        return sorted_values[0]
    pos = max(0.0, min(len(sorted_values) - 1, p * (len(sorted_values) - 1)))
    lo = int(math.floor(pos))
    hi = int(math.ceil(pos))
    if lo == hi:
        return sorted_values[lo]
    frac = pos - lo
    return sorted_values[lo] + frac * (sorted_values[hi] - sorted_values[lo])


def _is_window_reset(prev_used, curr_used, prev_resets_at, curr_resets_at,
                     prev_win_tokens=None, curr_win_tokens=None):
    if prev_win_tokens is not None and curr_win_tokens is not None and curr_win_tokens < prev_win_tokens:
        return True
    if prev_used is None or curr_used is None:
        return False
    if curr_used < prev_used - 1.0:
        return True
    prev_dt = _parse_iso(prev_resets_at)
    curr_dt = _parse_iso(curr_resets_at)
    if prev_dt is not None and curr_dt is not None:
        if abs((curr_dt - prev_dt).total_seconds()) > RESET_TIME_TOLERANCE_SECONDS:
            return True
    return False


def _same_metric(a, b, tol=1e-6):
    if a is None and b is None:
        return True
    if a is None or b is None:
        return False
    return abs(float(a) - float(b)) <= tol


class DirectUsageStore:
    """Minimal SQLite snapshot store for per-day direct-login usage estimation.

    Sub2API provides instantaneous 7-day utilization, credit balance, and
    cumulative window_stats (Sub2API-only traffic). Storing change-deduplicated
    snapshots lets us slice consumption down to any single day or date range
    without calling extra daily trend APIs.
    """

    def __init__(
        self,
        db_path,
        account_id=1,
        tz='Asia/Shanghai',
        seven_day_cost_override=None,
        credit_cost_ratio=0.0,
    ):
        self.db_path = Path(db_path)
        self.account_id = int(account_id)
        self.tz = tz
        self.zone = ZoneInfo(tz)
        self.seven_day_cost_override = (
            float(seven_day_cost_override)
            if seven_day_cost_override is not None and float(seven_day_cost_override) > 0
            else None
        )
        # OpenAI credits.balance is not a 1:1 USD amount and can expire/reset;
        # only convert credits into USD when explicitly configured (> 0).
        self.credit_cost_ratio = (
            float(credit_cost_ratio) if credit_cost_ratio is not None and float(credit_cost_ratio) > 0 else 0.0
        )
        self._initialized = False

    def _connect(self):
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        conn = sqlite3.connect(self.db_path, timeout=10.0)
        conn.row_factory = sqlite3.Row
        if not self._initialized:
            conn.execute('PRAGMA journal_mode=WAL')
            conn.execute(
                '''
                CREATE TABLE IF NOT EXISTS quota_snapshots (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    account_id INTEGER NOT NULL,
                    ts REAL NOT NULL,
                    local_date TEXT NOT NULL,
                    seven_day_used REAL,
                    seven_day_resets_at TEXT,
                    five_hour_used REAL,
                    five_hour_resets_at TEXT,
                    credits_balance REAL,
                    sub2_day_tokens INTEGER NOT NULL DEFAULT 0,
                    sub2_day_cost REAL NOT NULL DEFAULT 0.0,
                    sub2_day_requests INTEGER NOT NULL DEFAULT 0,
                    sub2_prev_day_tokens INTEGER,
                    sub2_prev_day_cost REAL,
                    window_sub2_tokens INTEGER,
                    window_sub2_cost REAL,
                    window_sub2_user_cost REAL,
                    window_sub2_requests INTEGER,
                    sample_hits INTEGER NOT NULL DEFAULT 1
                )
                '''
            )
            existing_cols = {
                row['name'] for row in conn.execute('PRAGMA table_info(quota_snapshots)').fetchall()
            }
            for col_name, col_def in (
                ('window_sub2_tokens', 'INTEGER'),
                ('window_sub2_cost', 'REAL'),
                ('window_sub2_user_cost', 'REAL'),
                ('window_sub2_requests', 'INTEGER'),
                ('sample_hits', 'INTEGER NOT NULL DEFAULT 1'),
            ):
                if col_name not in existing_cols:
                    conn.execute(f'ALTER TABLE quota_snapshots ADD COLUMN {col_name} {col_def}')
            conn.execute(
                'CREATE INDEX IF NOT EXISTS idx_snapshots_account_ts '
                'ON quota_snapshots (account_id, ts)'
            )
            conn.execute(
                'CREATE INDEX IF NOT EXISTS idx_snapshots_account_date '
                'ON quota_snapshots (account_id, local_date, ts)'
            )
            conn.commit()
            self._initialized = True
        return conn

    def last_snapshot_ts(self):
        if not self.db_path.exists():
            return None
        with self._connect() as conn:
            row = conn.execute(
                'SELECT ts FROM quota_snapshots WHERE account_id = ? ORDER BY ts DESC, id DESC LIMIT 1',
                (self.account_id,),
            ).fetchone()
            return float(row['ts']) if row is not None else None

    @staticmethod
    def _rows_identical(prev, curr_values):
        return (
            prev['local_date'] == curr_values['local_date']
            and _same_metric(prev['seven_day_used'], curr_values['seven_day_used'], tol=1e-4)
            and _same_metric(prev['credits_balance'], curr_values['credits_balance'], tol=1e-6)
            and prev['window_sub2_tokens'] == curr_values['window_sub2_tokens']
            and _same_metric(prev['window_sub2_cost'], curr_values['window_sub2_cost'], tol=1e-6)
            and _same_metric(prev['window_sub2_user_cost'], curr_values['window_sub2_user_cost'], tol=1e-6)
            and prev['window_sub2_requests'] == curr_values['window_sub2_requests']
            and not _is_window_reset(
                prev['seven_day_used'],
                curr_values['seven_day_used'],
                prev['seven_day_resets_at'],
                curr_values['seven_day_resets_at'],
                prev['window_sub2_tokens'],
                curr_values['window_sub2_tokens'],
            )
        )

    def record_snapshot(
        self,
        *,
        ts,
        seven_day_used=None,
        seven_day_resets_at=None,
        credits_balance=None,
        window_sub2_tokens=None,
        window_sub2_cost=None,
        window_sub2_user_cost=None,
        window_sub2_requests=None,
    ):
        ts_val = float(ts)
        local_date = datetime.fromtimestamp(ts_val, tz=timezone.utc).astimezone(self.zone).date().isoformat()
        s7 = _finite_nonneg(seven_day_used)
        bal = _finite_nonneg(credits_balance)
        win_tokens_num = _finite_nonneg(window_sub2_tokens)
        win_tokens = int(round(win_tokens_num)) if win_tokens_num is not None else None
        win_cost = _finite_nonneg(window_sub2_cost)
        win_user_cost = _finite_nonneg(window_sub2_user_cost)
        win_req_num = _finite_nonneg(window_sub2_requests)
        win_req = int(round(win_req_num)) if win_req_num is not None else None
        resets_str = seven_day_resets_at if isinstance(seven_day_resets_at, str) else None
        cutoff_ts = ts_val - RETENTION_DAYS * 86400

        curr_values = {
            'local_date': local_date,
            'seven_day_used': s7,
            'seven_day_resets_at': resets_str,
            'credits_balance': bal,
            'window_sub2_tokens': win_tokens,
            'window_sub2_cost': win_cost,
            'window_sub2_user_cost': win_user_cost,
            'window_sub2_requests': win_req,
        }

        with self._connect() as conn:
            # Two-point plateau compression: when the last two snapshots on the same
            # local_date already have identical metrics, extend the latest row's timestamp
            # in place instead of inserting duplicate idle rows.
            recent = conn.execute(
                '''
                SELECT id, ts, local_date, seven_day_used, seven_day_resets_at,
                       credits_balance, window_sub2_tokens, window_sub2_cost,
                       window_sub2_user_cost, window_sub2_requests, sample_hits
                FROM quota_snapshots
                WHERE account_id = ?
                ORDER BY ts DESC, id DESC
                LIMIT 2
                ''',
                (self.account_id,),
            ).fetchall()
            if (
                len(recent) == 2
                and ts_val >= float(recent[0]['ts'])
                and self._rows_identical(recent[0], curr_values)
                and self._rows_identical(recent[1], curr_values)
            ):
                conn.execute(
                    '''
                    UPDATE quota_snapshots
                    SET ts = ?, seven_day_resets_at = ?, sample_hits = COALESCE(sample_hits, 1) + 1
                    WHERE id = ?
                    ''',
                    (ts_val, resets_str, recent[0]['id']),
                )
            else:
                conn.execute(
                    '''
                    INSERT INTO quota_snapshots (
                        account_id, ts, local_date,
                        seven_day_used, seven_day_resets_at,
                        credits_balance,
                        sub2_day_tokens, sub2_day_cost, sub2_day_requests,
                        window_sub2_tokens, window_sub2_cost,
                        window_sub2_user_cost, window_sub2_requests,
                        sample_hits
                    ) VALUES (?, ?, ?, ?, ?, ?, 0, 0.0, 0, ?, ?, ?, ?, 1)
                    ''',
                    (
                        self.account_id,
                        ts_val,
                        local_date,
                        s7,
                        resets_str,
                        bal,
                        win_tokens,
                        win_cost,
                        win_user_cost,
                        win_req,
                    ),
                )
            conn.execute(
                'DELETE FROM quota_snapshots WHERE account_id = ? AND ts < ?',
                (self.account_id, cutoff_ts),
            )
            conn.commit()

    def _load_snapshots(self):
        if not self.db_path.exists():
            return []
        with self._connect() as conn:
            rows = conn.execute(
                '''
                SELECT ts, local_date, seven_day_used, seven_day_resets_at,
                       credits_balance, window_sub2_tokens, window_sub2_cost,
                       window_sub2_user_cost, window_sub2_requests,
                       COALESCE(sample_hits, 1) AS sample_hits
                FROM quota_snapshots
                WHERE account_id = ?
                ORDER BY ts ASC, id ASC
                ''',
                (self.account_id,),
            ).fetchall()
            return [dict(row) for row in rows]

    def _midnight_ts(self, day_str):
        d = date.fromisoformat(day_str)
        dt = datetime.combine(d, dt_time.min, tzinfo=self.zone)
        return dt.timestamp()

    def _compute_intervals(self, rows):
        """Convert chronological window_stats snapshots into per-day attributed intervals."""
        intervals = []
        for idx in range(1, len(rows)):
            prev = rows[idx - 1]
            curr = rows[idx]
            dt_sec = curr['ts'] - prev['ts']
            if dt_sec <= 0 or dt_sec > MAX_INTERVAL_SECONDS:
                continue
            prev_day = date.fromisoformat(prev['local_date'])
            curr_day = date.fromisoformat(curr['local_date'])
            day_diff = (curr_day - prev_day).days
            if day_diff < 0 or day_diff > 1:
                continue

            if (
                prev.get('window_sub2_cost') is None
                or curr.get('window_sub2_cost') is None
                or prev.get('window_sub2_tokens') is None
                or curr.get('window_sub2_tokens') is None
            ):
                continue

            reset = _is_window_reset(
                prev['seven_day_used'],
                curr['seven_day_used'],
                prev['seven_day_resets_at'],
                curr['seven_day_resets_at'],
                prev.get('window_sub2_tokens'),
                curr.get('window_sub2_tokens'),
            )
            if prev['seven_day_used'] is not None and curr['seven_day_used'] is not None:
                if reset:
                    delta_u = max(0.0, curr['seven_day_used'])
                else:
                    delta_u = max(0.0, curr['seven_day_used'] - prev['seven_day_used'])
            else:
                delta_u = 0.0

            saturated = (
                curr['seven_day_used'] is not None and curr['seven_day_used'] >= SATURATION_PERCENT
            )
            prev_saturated = (
                prev['seven_day_used'] is not None and prev['seven_day_used'] >= SATURATION_PERCENT
            )
            if prev['credits_balance'] is not None and curr['credits_balance'] is not None:
                raw_credit_drop = max(0.0, prev['credits_balance'] - curr['credits_balance'])
                # Dropping straight to exact 0 in a single snapshot interval indicates
                # promo credit expiry, reset, or upstream has_credits=false zeroing
                # rather than genuine incremental token consumption.
                is_zero_wipeout = (
                    raw_credit_drop > 0.0
                    and curr['credits_balance'] == 0.0
                    and (
                        reset
                        or (not saturated and not prev_saturated)
                        or prev['credits_balance'] >= CREDIT_WIPEOUT_MIN_BALANCE
                    )
                )
                delta_credits = 0.0 if is_zero_wipeout else raw_credit_drop
            else:
                delta_credits = 0.0
            if reset:
                win_delta_cost = max(0.0, curr['window_sub2_cost'])
                win_delta_tokens = max(0, curr['window_sub2_tokens'])
            else:
                win_delta_cost = max(0.0, curr['window_sub2_cost'] - prev['window_sub2_cost'])
                win_delta_tokens = max(0, curr['window_sub2_tokens'] - prev['window_sub2_tokens'])
            calibratable = not reset and not saturated and delta_credits == 0.0
            hits = max(1, int(curr.get('sample_hits') or 1))

            if day_diff == 0:
                intervals.append(
                    {
                        'local_date': curr['local_date'],
                        'start_ts': prev['ts'],
                        'end_ts': curr['ts'],
                        'delta_u': delta_u,
                        'delta_credits': delta_credits,
                        'delta_sub2_cost': win_delta_cost,
                        'delta_sub2_tokens': win_delta_tokens,
                        'reset': reset,
                        'saturated': saturated,
                        'calibratable': calibratable,
                        'sample_hits': hits,
                    }
                )
            else:
                midnight = self._midnight_ts(curr['local_date'])
                frac_prev = max(0.0, min(1.0, (midnight - prev['ts']) / dt_sec))
                frac_curr = 1.0 - frac_prev
                prev_tokens = int(round(win_delta_tokens * frac_prev))
                curr_tokens = win_delta_tokens - prev_tokens
                if frac_prev > 0:
                    intervals.append(
                        {
                            'local_date': prev['local_date'],
                            'start_ts': prev['ts'],
                            'end_ts': min(midnight, curr['ts']),
                            'delta_u': delta_u * frac_prev,
                            'delta_credits': delta_credits * frac_prev,
                            'delta_sub2_cost': win_delta_cost * frac_prev,
                            'delta_sub2_tokens': prev_tokens,
                            'reset': reset,
                            'saturated': saturated,
                            'calibratable': calibratable,
                            'sample_hits': 1,
                            'cross_midnight_whole': (delta_u, win_delta_cost),
                        }
                    )
                if frac_curr > 0:
                    intervals.append(
                        {
                            'local_date': curr['local_date'],
                            'start_ts': max(midnight, prev['ts']),
                            'end_ts': curr['ts'],
                            'delta_u': delta_u * frac_curr,
                            'delta_credits': delta_credits * frac_curr,
                            'delta_sub2_cost': win_delta_cost * frac_curr,
                            'delta_sub2_tokens': curr_tokens,
                            'reset': reset,
                            'saturated': saturated,
                            'calibratable': calibratable,
                            'sample_hits': hits,
                            'cross_midnight_second': True,
                        }
                    )
        return intervals

    def _window_cost_floor(self, rows):
        """Conservative lower bound for 100% 7-day quota cost from cumulative window_stats.

        In any unsaturated snapshot with cumulative window_sub2_cost, Sub2API's
        spend cannot exceed the total 7-day quota spend. Adding 1% to used_percent
        guards against integer-percent truncation overstating the floor.
        """
        floor = None
        for row in rows or ():
            used = row.get('seven_day_used')
            win_cost = row.get('window_sub2_cost')
            if (
                used is None
                or win_cost is None
                or used < MIN_WINDOW_FLOOR_PERCENT
                or used >= SATURATION_PERCENT
                or win_cost <= 0
            ):
                continue
            denom = min(100.0, float(used) + 1.0) / 100.0
            candidate = float(win_cost) / denom
            if floor is None or candidate > floor:
                floor = candidate
        return floor

    def _calibrate(self, intervals, rows=None):
        """Return (seven_day_cost_basis, mode) where mode is 'manual' | 'auto' | 'pending'."""
        if self.seven_day_cost_override is not None:
            return self.seven_day_cost_override, 'manual'

        window_floor = self._window_cost_floor(rows)
        samples = []
        block_u = 0.0
        block_cost = 0.0
        fallback_u = 0.0
        fallback_cost = 0.0
        last_end_ts = None

        for iv in intervals:
            if iv.get('cross_midnight_second'):
                last_end_ts = iv['end_ts']
                continue
            if not iv['calibratable']:
                block_u = 0.0
                block_cost = 0.0
                last_end_ts = iv['end_ts']
                continue
            if last_end_ts is not None and iv['start_ts'] - last_end_ts > MAX_INTERVAL_SECONDS:
                block_u = 0.0
                block_cost = 0.0

            if 'cross_midnight_whole' in iv:
                du, dc = iv['cross_midnight_whole']
            else:
                du, dc = iv['delta_u'], iv['delta_sub2_cost']

            block_u += du
            block_cost += dc
            fallback_u += du
            fallback_cost += dc
            last_end_ts = iv['end_ts']

            if block_u >= MIN_CALIBRATION_BLOCK_PERCENT:
                if block_cost > 0:
                    samples.append((block_cost / block_u) * 100.0)
                block_u = 0.0
                block_cost = 0.0

        interval_basis = None
        if samples:
            samples.sort()
            if len(samples) == 2:
                interval_basis = samples[1]
            else:
                interval_basis = _percentile(samples, 0.85)
        elif fallback_u >= FALLBACK_CALIBRATION_BLOCK_PERCENT and fallback_cost > 0:
            interval_basis = (fallback_cost / fallback_u) * 100.0

        if interval_basis is not None:
            basis = max(interval_basis, window_floor) if window_floor is not None else interval_basis
            return basis, 'auto'
        if window_floor is not None:
            return window_floor, 'auto'

        return None, 'pending'

    def _compute_partial_coverage(self, start_str, end_str, cov_start_ts, cov_end_ts, start_ts=None):
        range_start_ts = self._midnight_ts(start_str) if start_ts is None else start_ts
        next_day_str = (date.fromisoformat(end_str) + timedelta(days=1)).isoformat()
        range_end_ts = self._midnight_ts(next_day_str)
        now_ts = datetime.now(timezone.utc).timestamp()
        effective_end_ts = min(range_end_ts, now_ts)
        missing_start = cov_start_ts - range_start_ts > PARTIAL_COVERAGE_GRACE_SECONDS
        missing_end = (
            range_end_ts < now_ts
            and (effective_end_ts - cov_end_ts) > PARTIAL_COVERAGE_GRACE_SECONDS
        )
        return missing_start or missing_end

    def estimate_range(self, start_date, end_date, *, start_at=None):
        """Estimate direct-login usage over the requested dates and optional exact start."""
        start_str = start_date.isoformat() if isinstance(start_date, date) else str(start_date)
        end_str = end_date.isoformat() if isinstance(end_date, date) else str(end_date)

        rows = self._load_snapshots()
        intervals = self._compute_intervals(rows)
        basis, mode = self._calibrate(intervals, rows)
        step_cost = round(basis / 100.0, 2) if basis is not None else None

        latest = rows[-1] if rows else None
        window_ref = None
        if (
            latest is not None
            and latest.get('seven_day_used') is not None
            and latest.get('window_sub2_cost') is not None
        ):
            w_used = float(latest['seven_day_used'])
            w_sub2_cost = float(latest['window_sub2_cost'])
            w_sub2_user_cost = (
                round(float(latest['window_sub2_user_cost']), 4)
                if latest.get('window_sub2_user_cost') is not None
                else None
            )
            w_sub2_tokens = int(latest['window_sub2_tokens'] or 0)
            w_sub2_requests = (
                int(latest['window_sub2_requests'])
                if latest.get('window_sub2_requests') is not None
                else None
            )
            w_min_basis = round(w_sub2_cost / (w_used / 100.0), 2) if w_used > 0 else None
            w_direct_cost = round(max(0.0, (w_used / 100.0) * basis - w_sub2_cost), 4) if basis is not None else None
            window_ref = {
                'used_percent': round(w_used, 2),
                'sub2_cost': round(w_sub2_cost, 4),
                'sub2_user_cost': w_sub2_user_cost,
                'sub2_tokens': w_sub2_tokens,
                'sub2_requests': w_sub2_requests,
                'min_full_cost': w_min_basis,
                'direct_cost': w_direct_cost,
            }

        start_ts = start_at.timestamp() if start_at is not None else None
        in_range = [iv for iv in intervals if start_str <= iv['local_date'] <= end_str
                    and (start_ts is None or iv['start_ts'] >= start_ts)]
        if not in_range:
            in_range_snaps = [r for r in rows if start_str <= r['local_date'] <= end_str
                              and (start_ts is None or r['ts'] >= start_ts)]
            if in_range_snaps:
                snap_count = sum(max(1, int(r.get('sample_hits') or 1)) for r in in_range_snaps)
                first_iso = datetime.fromtimestamp(in_range_snaps[0]['ts'], tz=timezone.utc).astimezone(self.zone).isoformat()
                meta = {
                    'status': 'collecting',
                    'quota_percent': 0.0,
                    'total_quota_percent': 0.0,
                    'credits_delta': 0.0,
                    'sub2_cost': 0.0,
                    'total_account_cost': None,
                    'seven_day_cost_basis': round(basis, 4) if basis is not None else None,
                    'step_cost': step_cost,
                    'calibration_mode': mode,
                    'sample_count': snap_count,
                    'coverage_start': first_iso,
                    'coverage_end': first_iso,
                    'is_partial_coverage': True,
                }
                return {
                    'status': 'collecting',
                    'calibration_mode': mode,
                    'seven_day_cost_basis': round(basis, 4) if basis is not None else None,
                    'step_cost': step_cost,
                    'total_quota_percent': 0.0,
                    'direct_quota_percent': 0.0,
                    'credits_delta': 0.0,
                    'sub2_cost': 0.0,
                    'total_account_cost': None,
                    'direct_cost': None,
                    'direct_tokens': None,
                    'sample_count': snap_count,
                    'coverage_start': first_iso,
                    'coverage_end': first_iso,
                    'is_partial_coverage': True,
                    'window_ref': window_ref,
                    'row': {
                        'user_id': DIRECT_USER_ID,
                        'email': DIRECT_USER_LABEL,
                        'requests': None,
                        'input_tokens': None,
                        'output_tokens': None,
                        'cache_tokens': None,
                        'total_tokens': None,
                        'cost': None,
                        'actual_cost': None,
                        'is_estimated': True,
                        'direct_usage': meta,
                    },
                }
            return {
                'status': 'no_data',
                'calibration_mode': mode,
                'seven_day_cost_basis': round(basis, 4) if basis is not None else None,
                'step_cost': step_cost,
                'total_quota_percent': 0.0,
                'direct_quota_percent': 0.0,
                'credits_delta': 0.0,
                'sub2_cost': 0.0,
                'total_account_cost': None,
                'direct_cost': None,
                'direct_tokens': None,
                'sample_count': 0,
                'coverage_start': None,
                'coverage_end': None,
                'is_partial_coverage': False,
                'window_ref': window_ref,
                'row': None,
            }

        delta_u = sum(iv['delta_u'] for iv in in_range)
        delta_credits = sum(iv['delta_credits'] for iv in in_range)
        sub2_cost = sum(iv['delta_sub2_cost'] for iv in in_range)
        sub2_tokens = sum(iv['delta_sub2_tokens'] for iv in in_range)
        sample_count = sum(max(1, int(iv.get('sample_hits') or 1)) for iv in in_range) + 1
        cov_start_ts = in_range[0]['start_ts']
        cov_end_ts = in_range[-1]['end_ts']
        cov_start = datetime.fromtimestamp(cov_start_ts, tz=timezone.utc).astimezone(self.zone).isoformat()
        cov_end = datetime.fromtimestamp(cov_end_ts, tz=timezone.utc).astimezone(self.zone).isoformat()
        is_partial = self._compute_partial_coverage(start_str, end_str, cov_start_ts, cov_end_ts, start_ts)

        # Global tokens-per-dollar fallback for days where only direct login was active.
        global_sub2_cost = sum(iv['delta_sub2_cost'] for iv in intervals)
        global_sub2_tokens = sum(iv['delta_sub2_tokens'] for iv in intervals)
        tokens_per_dollar = None
        if sub2_cost > 0 and sub2_tokens > 0:
            tokens_per_dollar = sub2_tokens / sub2_cost
        elif global_sub2_cost > 0 and global_sub2_tokens > 0:
            tokens_per_dollar = global_sub2_tokens / global_sub2_cost
        elif (
            latest is not None
            and (latest.get('window_sub2_cost') or 0) > 0
            and (latest.get('window_sub2_tokens') or 0) > 0
        ):
            tokens_per_dollar = float(latest['window_sub2_tokens']) / float(latest['window_sub2_cost'])

        credit_cost = delta_credits * self.credit_cost_ratio

        if basis is not None:
            quota_cost = (delta_u / 100.0) * basis
            total_account_cost = quota_cost + credit_cost
            direct_cost = max(0.0, total_account_cost - sub2_cost)
            direct_quota_cost = max(0.0, quota_cost - sub2_cost)
            direct_quota_percent = (
                min(delta_u, (direct_quota_cost / quota_cost) * delta_u)
                if quota_cost > 0 and delta_u > 0
                else 0.0
            )
            direct_tokens = (
                int(round(direct_cost * tokens_per_dollar))
                if direct_cost > 0 and tokens_per_dollar is not None
                else (0 if direct_cost == 0 else None)
            )
            has_direct = (
                direct_cost >= 0.001
                or (direct_tokens is not None and direct_tokens >= 1)
                or direct_quota_percent >= 0.1
            )
            status = 'ok' if has_direct else 'zero'
        elif delta_u == 0 and delta_credits > 0:
            total_account_cost = credit_cost
            direct_cost = max(0.0, total_account_cost - sub2_cost)
            direct_quota_percent = 0.0
            direct_tokens = (
                int(round(direct_cost * tokens_per_dollar))
                if direct_cost > 0 and tokens_per_dollar is not None
                else (0 if direct_cost == 0 else None)
            )
            has_direct = direct_cost >= 0.001 or (direct_tokens is not None and direct_tokens >= 1)
            status = 'ok' if has_direct else 'zero'
        elif delta_u == 0 and delta_credits == 0:
            total_account_cost = 0.0
            direct_cost = 0.0
            direct_quota_percent = 0.0
            direct_tokens = 0
            has_direct = False
            status = 'zero'
        else:
            # 7-day quota moved, but calibration basis is not yet available.
            total_account_cost = None
            direct_cost = None
            direct_tokens = None
            direct_quota_percent = delta_u if (delta_u > 0 and sub2_cost == 0) else 0.0
            has_direct = delta_u >= 0.1 and sub2_cost == 0
            status = 'pending_calibration'

        meta = {
            'status': status,
            'quota_percent': round(direct_quota_percent, 2),
            'total_quota_percent': round(delta_u, 2),
            'credits_delta': round(delta_credits, 6),
            'sub2_cost': round(sub2_cost, 6),
            'total_account_cost': round(total_account_cost, 6) if total_account_cost is not None else None,
            'seven_day_cost_basis': round(basis, 4) if basis is not None else None,
            'step_cost': step_cost,
            'calibration_mode': mode,
            'sample_count': sample_count,
            'coverage_start': cov_start,
            'coverage_end': cov_end,
            'is_partial_coverage': is_partial,
        }

        row = {
            'user_id': DIRECT_USER_ID,
            'email': DIRECT_USER_LABEL,
            'requests': None,
            'input_tokens': None,
            'output_tokens': None,
            'cache_tokens': None,
            'total_tokens': direct_tokens,
            'cost': round(direct_cost, 6) if direct_cost is not None else None,
            'actual_cost': round(direct_cost, 6) if direct_cost is not None else None,
            'is_estimated': True,
            'direct_usage': meta,
        }

        return {
            'status': status,
            'calibration_mode': mode,
            'seven_day_cost_basis': round(basis, 4) if basis is not None else None,
            'step_cost': step_cost,
            'total_quota_percent': round(delta_u, 2),
            'direct_quota_percent': round(direct_quota_percent, 2),
            'credits_delta': round(delta_credits, 6),
            'sub2_cost': round(sub2_cost, 6),
            'total_account_cost': round(total_account_cost, 6) if total_account_cost is not None else None,
            'direct_cost': round(direct_cost, 6) if direct_cost is not None else None,
            'direct_tokens': direct_tokens,
            'sample_count': sample_count,
            'coverage_start': cov_start,
            'coverage_end': cov_end,
            'is_partial_coverage': is_partial,
            'window_ref': window_ref,
            'row': row,
        }
