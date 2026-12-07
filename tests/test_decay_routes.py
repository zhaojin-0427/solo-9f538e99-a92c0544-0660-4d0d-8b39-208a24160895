import os
import sys

import pytest

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from app import create_app  # noqa: E402


@pytest.fixture()
def client(tmp_path):
    app = create_app(
        {
            "TESTING": True,
            "DATABASE": str(tmp_path / "test.sqlite3"),
            "SECRET_KEY": "test",
        }
    )
    return app.test_client()


def test_decay_page_renders(client):
    r = client.get("/decay")
    assert r.status_code == 200
    html = r.get_data(as_text=True)
    assert "余音对照" in html
    assert "软吊" in html and "实挂" in html
    # 规则口径在页面上写明
    assert "200 ms" in html and "40 ms" in html and "20 ms" in html
    assert "五个连续完整窗" in html
    assert "时长下界" in html
    # 阈值输入与两段文件控件
    assert 'id="min-shorten"' in html
    assert 'id="soft-file"' in html and 'id="hard-file"' in html


def test_decay_nav_link_present_on_bench(client):
    html = client.get("/bench/A").get_data(as_text=True)
    assert '/decay' in html and "余音对照" in html


def test_decay_static_assets_served(client):
    for p in ("/static/js/decay-core.js", "/static/js/decay-app.js"):
        r = client.get(p)
        assert r.status_code == 200
        assert len(r.get_data()) > 500


def test_decay_page_has_no_server_side_post_state(client):
    # 录音不上传：没有对应的 POST 分析路由，分析全部在浏览器完成。
    r = client.post("/decay", data={})
    assert r.status_code == 405
