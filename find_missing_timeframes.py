#!/usr/bin/env python3
"""Scan Discord JSON exports to find missing timeframes (gaps >= 2 days)."""
import json
import sys
from datetime import datetime, timezone, timedelta
from pathlib import Path

def prompt(p, default=""):
    v = input(f"{p} [{default}]: ").strip()
    if not v: return default
    if len(v) >= 2 and v[0] == v[-1] and v[0] in ('"', "'"):
        v = v[1:-1]
    return v

def parse_ts(ts_str):
    if not ts_str:
        return None
    if ts_str.endswith('Z'):
        ts_str = ts_str[:-1] + '+00:00'
    try:
        return datetime.fromisoformat(ts_str)
    except Exception:
        return None

def main():
    print('=== Discord Missing Timeframe Scanner ===\n')
    
    folder_input = prompt('Path to folder containing .json files')
    folder = Path(folder_input)
    if not folder.is_dir():
        print(f'[ERROR] Not a folder: {folder}')
        sys.exit(1)

    start_date_str = prompt('Known channel creation date (YYYY-MM-DD)', '2020-02-04')
    try:
        channel_start = datetime.fromisoformat(start_date_str + 'T00:00:00+00:00')
    except Exception:
        print('[ERROR] Invalid date format.')
        sys.exit(1)

    json_files = sorted([f for f in folder.glob('*.json') if f.is_file()])
    if not json_files:
        print('No .json files found in the folder.')
        sys.exit(1)

    print(f'\nScanning {len(json_files)} JSON file(s)...')

    all_messages = {}
    
    for jf in json_files:
        try:
            with open(jf, 'r', encoding='utf-8') as f:
                data = json.load(f)
                for msg in data.get('messages', []):
                    mid = msg.get('id')
                    ts_str = msg.get('timestamp')
                    if mid and ts_str:
                        dt = parse_ts(ts_str)
                        if dt:
                            all_messages[mid] = dt
        except Exception as e:
            print(f'  [WARN] Could not read {jf.name}: {e}')

    if not all_messages:
        print('No valid messages found in the JSON files.')
        sys.exit(1)

    print(f'Total unique messages found: {len(all_messages):,}')
    
    # Sort messages chronologically
    sorted_times = sorted(all_messages.values())
    first_msg = sorted_times[0]
    last_msg = sorted_times[-1]

    print(f'Earliest message: {first_msg.strftime("%Y-%m-%d %H:%M:%S")}')
    print(f'Latest message:   {last_msg.strftime("%Y-%m-%d %H:%M:%S")}')

    gaps = []
    GAP_THRESHOLD = timedelta(days=2)

    # 1. Check gap from channel creation to first message
    gap_start = channel_start - first_msg
    if gap_start >= GAP_THRESHOLD:
        gaps.append({
            'start': channel_start,
            'end': first_msg,
            'duration': gap_start,
            'type': 'Start of channel to first captured message'
        })

    # 2. Check gaps between consecutive messages
    for i in range(1, len(sorted_times)):
        prev_time = sorted_times[i-1]
        curr_time = sorted_times[i]
        gap = curr_time - prev_time
        
        if gap >= GAP_THRESHOLD:
            gaps.append({
                'start': prev_time,
                'end': curr_time,
                'duration': gap,
                'type': 'Gap between messages'
            })

    # Write output
    out_file = folder / 'timeframes.txt'
    print(f'\nFound {len(gaps)} gap(s) of 2+ days.')
    print(f'Writing report to: {out_file}')

    with open(out_file, 'w', encoding='utf-8') as f:
        f.write('=== Missing Timeframes Report ===\n')
        f.write(f'Generated: {datetime.now().astimezone().isoformat()}\n')
        f.write(f'Channel Start Date set to: {channel_start.strftime("%Y-%m-%d")}\n')
        f.write(f'Earliest Message: {first_msg.strftime("%Y-%m-%d %H:%M:%S")}\n')
        f.write(f'Latest Message:   {last_msg.strftime("%Y-%m-%d %H:%M:%S")}\n')
        f.write(f'Gap Threshold: 2 days\n')
        f.write('='*40 + '\n\n')

        if not gaps:
            f.write('No gaps of 2+ days found. The timeline is continuous!\n')
        else:
            for idx, g in enumerate(gaps, 1):
                days = g['duration'].days
                hours = g['duration'].seconds // 3600
                
                f.write(f'[{idx}] {g["type"]}\n')
                f.write(f'    Starts: {g["start"].strftime("%Y-%m-%d %H:%M:%S")}\n')
                f.write(f'    Ends:   {g["end"].strftime("%Y-%m-%d %H:%M:%S")}\n')
                f.write(f'    Length: {days} days, {hours} hours\n\n')

    print('\n--- Done! ---')
    print(f'You can view the report here: {out_file}')

if __name__ == '__main__':
    main()