"""Explicit opt-in live recall comparison using only synthetic memories in a temporary SQLite database."""

import argparse
from collections import Counter
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
import os
from pathlib import Path
import statistics
import tempfile
import time

import httpx


PRIVATE = 'private:111111'
CASES = [
    ('past', '猎户座大星云里有刚刚诞生的恒星。', '上次你看的那个生小星星的地方叫什么？'),
    ('past', '小满拍到英仙座流星雨，照片得了一等奖。', '谁拍的天上掉下来的那些光拿了奖？'),
    ('fact', '小满爱喝燕麦拿铁，但是不能喝牛奶。', '给小满点饮料要避开什么？'),
    ('fact', '阿禾喜欢纯牛奶，喝咖啡会睡不着。', '谁一喝提神的就彻夜清醒？'),
    ('fact', '爸爸原先答应周六去水族馆看水母。', '水族馆最初约的是哪天？'),
    ('fact', '后来爸爸说周六要加班，看水母改到星期天了。', '爸爸最后定下周几去看水母？'),
    ('fact', '我给阿禾的橘猫画了肖像，画得太圆，大家叫它南瓜饼。', '那只被你画成点心的毛孩子是谁家的？'),
    ('past', '小满学会做南瓜饼，发了一盘刚炸好的点心。', '南瓜饼是谁炸的？'),
    ('fact', '上次我比赛落选，爸爸一直陪我到我不哭了。', '你没被选上那回是谁哄你的？'),
    ('past', '阿禾上次跑步比赛拿了第二名。', '谁在赛道上拿了银牌？'),
    ('log', '小满准备考研，每天都泡在图书馆。', '那个在备考的人最近去哪儿自习了？'),
    ('fact', '爸爸昨天熬到凌晨三点修程序，今天很困。', '他昨晚为什么那么晚才合眼？'),
    ('fact', '阿禾把自己做的纸船送给我当生日礼物。', '我过生日收到的折纸是谁给的？'),
    ('fact', '我给小满织了一条围巾作生日礼物。', '小满脖子上那件手工礼物是谁做的？'),
    ('fact', '我和爸爸在海边露营，半夜帐篷被风刮倒了。', '哪次咱俩睡在外面，差点连窝都没了？'),
    ('log', '阿禾去水族馆拍了一只蓝色的水母。', '蓝色的水母是谁拍的？'),
]
NEGATIVES = ['你去年在哪个城市学的钢琴？', '小满是不是也去海边露营了？',
             '那只被你画成点心的猫叫什么真名？', '给我讲讲你和阿禾上次一起去火星的事。']


def compare(root):
    os.environ.update(EXTRAS_DATA_DIR=str(root), EXTRAS_CONFIG=str(root / 'config'), BRIDGE_CONFIG=str(root / 'bridge'))
    import memory_core as core
    (root / core.DIRECTORY).mkdir()
    with closing(core.connect(root / core.DIRECTORY / 'memory.db', create=True)) as conn:
        import associations
        import consolidate
        import memory
        import recall_index
        import semantic
        import store

        if store.LOCK.root != root:
            raise RuntimeError('Test requires a fresh interpreter')
        store.save_json(store.BRIDGE_CONFIG, {'ownerQQ': 111111})
        store.save_json(store.EXTRAS_CONFIG, {'memory': {'associations': True}})
        active, archive = [], []
        for index, (kind, text, query) in enumerate(CASES):
            row = dict(id=str(index), subject='self', created=1700000000 + index, updated=1700000000 + index,
                       source=PRIVATE if kind == 'fact' else 'play:main', text=text)
            if kind != 'fact':
                row.update(kind='log')
            if kind == 'past':
                row.update(archiveReason='evicted')
                archive.append(row)
            else:
                active.append(row)
        store.save_json(memory.PATH, {'entries': active})
        store.save_json(memory.ARCHIVE_PATH, {'entries': archive})
        with httpx.Client(timeout=12) as client:
            semantic.sync(conn, client)
        if semantic.report(conn, True)['missing']:
            raise RuntimeError('Synthetic indexing incomplete')

        def run(pair):
            index, question = pair
            target = str(index) if index < len(CASES) else None
            stats = Counter()
            elapsed = None
            for mode in ('original', 'hybrid'):
                try:
                    start = time.monotonic()
                    extra = recall_index.search(PRIVATE, question) if mode == 'hybrid' else []
                    if mode == 'hybrid':
                        elapsed = time.monotonic() - start
                    chosen = associations.select(PRIVATE, question, consolidate.complete, extra)
                    picked = chosen[0]['id'] if chosen else None
                    if picked != target:
                        print(mode, 'question', index, 'expected', target, 'picked', picked, flush=True)
                    if target is None:
                        stats[mode + '_abstain'] += int(picked is None)
                    else:
                        stats[mode + '_correct'] += int(picked == target)
                        rows = memory.recall([], question, PRIVATE, incoming='', selected=chosen)
                        stats[mode + '_included'] += int(any(item.get('id') == target for item in rows))
                except Exception as error:
                    stats[mode + '_errors'] += 1
                    print(mode, index, type(error).__name__, flush=True)
            return stats, elapsed

        queries = [query for kind, text, query in CASES] + NEGATIVES
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(run, enumerate(queries)))
        summary = Counter()
        for stats, elapsed in results:
            summary.update(stats)
        delays = [elapsed for stats, elapsed in results if elapsed is not None]
        print('positive', len(CASES), 'negative', len(NEGATIVES), dict(summary))
        if delays:
            print('semantic lookup median ms', round(statistics.median(delays) * 1000))
        if summary['original_errors'] or summary['hybrid_errors']:
            raise SystemExit(1)


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--live', action='store_true', required=True)
    parser.parse_args()
    with tempfile.TemporaryDirectory() as directory:
        compare(Path(directory))
