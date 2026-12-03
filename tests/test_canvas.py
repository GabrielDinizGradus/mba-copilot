"""Tests for the optional Canvas sync: naming, listing, safety checks and import."""

from __future__ import annotations

import asyncio
import io
import zipfile
from typing import Any

import pytest
from fastapi import HTTPException
from pptx import Presentation
from pptx.util import Inches

from serverless.backend import index as backend

BASE = "https://canvas.example.edu"


@pytest.fixture
def canvas(monkeypatch: pytest.MonkeyPatch) -> None:
    """Canvas set up with a test token and address."""
    monkeypatch.setattr(backend.config, "CANVAS_API_TOKEN", "canvas-test-token")
    monkeypatch.setattr(backend.config, "CANVAS_BASE_URL", BASE)


@pytest.mark.parametrize(
    ("term", "expected"),
    [("Fall 2026", "Fall 26"), ("Spring 2026", "Spring 26"), ("Default Term", None), (None, None)],
)
def test_short_term(term: str | None, expected: str | None) -> None:
    """Terms shorten to season and two-digit year; terms without one give None."""
    assert backend.short_term(term) == expected


@pytest.mark.parametrize(
    ("name", "term", "expected"),
    [
        ("Marketing (Kristen Lane) SP2026", "Spring 2026", "Spring 26 - Marketing"),
        (
            "DROMB8162_001_2026_3 - AI Deployment: From Feasibility to ROI",
            "Fall 2026",
            "Fall 26 - AI Deployment: From Feasibility to ROI",
        ),
        (
            "Corporate Finance (Half-Term) (Daniel Wolfenzon) SP2026",
            "Spring 2026",
            "Spring 26 - Corporate Finance (Half-Term)",
        ),
        ("CBS Waiver Requests", "Default Term", "CBS Waiver Requests"),
        ("Pricing / Revenue (A. Prof) FA2026", "Fall 2026", "Fall 26 - Pricing - Revenue"),
    ],
)
def test_suggested_folder(name: str, term: str, expected: str) -> None:
    """A course's default folder drops the code, instructor and term tag, and has no slash."""
    assert backend.suggested_folder(name, term) == expected


def test_status_without_token(monkeypatch: pytest.MonkeyPatch) -> None:
    """With no token, sync reports itself off."""
    monkeypatch.setattr(backend.config, "CANVAS_API_TOKEN", None)
    assert asyncio.run(backend.canvas_status())["configured"] is False


def test_status_refuses_http_address(monkeypatch: pytest.MonkeyPatch) -> None:
    """A Canvas address that isn't https keeps sync off, so the token never goes out in clear."""
    monkeypatch.setattr(backend.config, "CANVAS_API_TOKEN", "t")
    monkeypatch.setattr(backend.config, "CANVAS_BASE_URL", "http://canvas.example.edu")
    assert asyncio.run(backend.canvas_status()) == {"configured": False, "base_url": None}


def test_status_never_returns_token(canvas: None) -> None:
    """The status answer names the Canvas address only."""
    result = asyncio.run(backend.canvas_status())
    assert result == {"configured": True, "base_url": BASE}
    assert "canvas-test-token" not in str(result)


def test_next_link_must_stay_on_canvas(canvas: None) -> None:
    """A pagination link to another host is ignored, so the token isn't sent there."""
    good = (
        f'<{BASE}/api/v1/courses?page=2>; rel="next", <{BASE}/api/v1/courses?page=1>; rel="first"'
    )
    assert backend._canvas_next_link(good) == f"{BASE}/api/v1/courses?page=2"
    assert backend._canvas_next_link('<https://evil.example/x>; rel="next"') is None


def test_listing_without_token_is_refused(monkeypatch: pytest.MonkeyPatch) -> None:
    """Listing courses before Canvas is set up answers 400 with a plain message."""
    monkeypatch.setattr(backend.config, "CANVAS_API_TOKEN", None)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(backend.canvas_courses())
    assert exc.value.status_code == 400


def test_courses_are_named_and_sorted(canvas: None, monkeypatch: pytest.MonkeyPatch) -> None:
    """Courses come back newest term first, each with its suggested folder."""

    async def fake_get_all(_path: str) -> list[dict[str, Any]]:
        return [
            {
                "id": 1,
                "name": "Marketing (K. Lane) SP2026",
                "term": {"name": "Spring 2026", "start_at": "2026-01-10"},
            },
            {
                "id": 2,
                "name": "Negotiations (D. Brown) FA2026",
                "term": {"name": "Fall 2026", "start_at": "2026-09-01"},
            },
            {"id": 3},
        ]

    monkeypatch.setattr(backend, "canvas_get_all", fake_get_all)
    courses = asyncio.run(backend.canvas_courses())["courses"]
    assert [c["id"] for c in courses] == [2, 1]
    assert courses[0]["suggested_folder"] == "Fall 26 - Negotiations"


def test_files_keep_readable_types_with_folder_paths(
    canvas: None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Only file types the copilot reads are listed, unlocked, with their folder path."""

    async def fake_get_all(path: str) -> list[dict[str, Any]]:
        if "/folders" in path:
            return [
                {"id": 10, "full_name": "course files"},
                {"id": 11, "full_name": "course files/Class Slides"},
            ]
        return [
            {"id": 1, "display_name": "Session 1.pdf", "folder_id": 11, "size": 5},
            {"id": 2, "display_name": "data.xlsx", "folder_id": 11, "size": 5},
            {"id": 3, "display_name": "Locked.pdf", "folder_id": 11, "locked_for_user": True},
            {"id": 4, "display_name": "Syllabus.docx", "folder_id": 10},
            {"id": 5, "display_name": "Show.ppsx", "folder_id": 11},
        ]

    monkeypatch.setattr(backend, "canvas_get_all", fake_get_all)
    files = asyncio.run(backend.canvas_course_files(7))["files"]
    assert [(f["id"], f["folder"]) for f in files] == [
        (4, "(top level)"),
        (1, "Class Slides"),
        (5, "Class Slides"),
    ]


def test_import_refuses_bad_paths(canvas: None) -> None:
    """A path with '..' or an unreadable type is refused before anything is downloaded."""
    for name in ["../x.pdf", "Fall 26/x.xlsx"]:
        with pytest.raises(HTTPException) as exc:
            asyncio.run(
                backend.canvas_import(backend.CanvasImportRequest(file_id=1, filename=name))
            )
        assert exc.value.status_code == 400


def test_import_parses_downloaded_file(canvas: None, monkeypatch: pytest.MonkeyPatch) -> None:
    """An import downloads the file and returns the same shape as /extract."""
    seen: dict[str, Any] = {}

    async def fake_download(file_id: int) -> bytes:
        seen["id"] = file_id
        return b"hello"

    async def fake_extract(file_obj: Any, path: str, *, replace_ids: Any = ()) -> dict[str, Any]:
        seen["name"], seen["path"], seen["replace"] = file_obj.filename, path, list(replace_ids)
        return {
            "document_id": "doc_1",
            "filename": path,
            "total_chunks": 1,
            "chunks": [],
            "uploaded_at": "",
        }

    monkeypatch.setattr(backend, "canvas_download", fake_download)
    monkeypatch.setattr(backend, "_extract_and_dedupe", fake_extract)
    request = backend.CanvasImportRequest(
        file_id=42, filename="Fall 26 - X/Session 1.pdf", replace_ids=["d1"]
    )
    result = asyncio.run(backend.canvas_import(request))
    assert result["filename"] == "Fall 26 - X/Session 1.pdf"
    assert seen == {
        "id": 42,
        "name": "Session 1.pdf",
        "path": "Fall 26 - X/Session 1.pdf",
        "replace": ["d1"],
    }


def test_import_failure_is_clean(canvas: None, monkeypatch: pytest.MonkeyPatch) -> None:
    """A download failure gives a plain 500, never the exception text."""

    async def broken(_file_id: int) -> bytes:
        raise RuntimeError("secret-internal-error")

    monkeypatch.setattr(backend, "canvas_download", broken)
    with pytest.raises(HTTPException) as exc:
        asyncio.run(
            backend.canvas_import(backend.CanvasImportRequest(file_id=1, filename="a/b.pdf"))
        )
    assert exc.value.status_code == 500
    assert "secret" not in str(exc.value.detail)


def test_ppsx_is_read_like_pptx() -> None:
    """A .ppsx slide show is parsed into text like a .pptx."""
    prs = Presentation()
    slide = prs.slides.add_slide(prs.slide_layouts[5])
    slide.shapes.add_textbox(
        Inches(1), Inches(1), Inches(4), Inches(1)
    ).text_frame.text = "Game theory"
    buf = io.BytesIO()
    prs.save(buf)
    src = zipfile.ZipFile(io.BytesIO(buf.getvalue()))
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as dst:
        for item in src.infolist():
            data = src.read(item.filename)
            if item.filename == "[Content_Types].xml":
                data = data.replace(b"presentation.main+xml", b"slideshow.main+xml")
            dst.writestr(item, data)
    chunks = backend.extract_structured_chunks(backend._make_file_obj(out.getvalue(), "deck.ppsx"))
    assert "Game theory" in chunks[0]["text"]


def test_defaults_parse_and_ignore_bad_values(monkeypatch: pytest.MonkeyPatch) -> None:
    """Saved defaults come back cleaned; malformed entries and bad JSON are ignored."""
    monkeypatch.setenv(
        "CANVAS_SYNC_DEFAULTS",
        '{"12": {"dest": "Fall 26 - X", "folders": ["Slides", 3], "skip": [5, "a"],'
        ' "known": ["Slides", "Cases"]},'
        ' "x": {"dest": "Y", "folders": []}, "13": {"dest": 1, "folders": []}}',
    )
    assert asyncio.run(backend.canvas_defaults()) == {
        "choices": {
            "12": {
                "dest": "Fall 26 - X",
                "folders": ["Slides"],
                "skip": [5],
                "known": ["Slides", "Cases"],
            }
        }
    }
    monkeypatch.setenv("CANVAS_SYNC_DEFAULTS", "not json")
    assert asyncio.run(backend.canvas_defaults()) == {"choices": {}}
    monkeypatch.delenv("CANVAS_SYNC_DEFAULTS")
    assert asyncio.run(backend.canvas_defaults()) == {"choices": {}}


def test_admin_sites_sort_after_term_courses(canvas: None, monkeypatch: pytest.MonkeyPatch) -> None:
    """Courses without a season term (waivers, exemption exams) come last."""

    async def fake_get_all(_path: str) -> list[dict[str, Any]]:
        return [
            {
                "id": 1,
                "name": "CBS Waiver Requests",
                "term": {"name": "Default Term"},
                "start_at": "2027-01-01",
            },
            {
                "id": 2,
                "name": "Marketing SP2026",
                "term": {"name": "Spring 2026", "start_at": "2026-01-10"},
            },
        ]

    monkeypatch.setattr(backend, "canvas_get_all", fake_get_all)
    assert [c["id"] for c in asyncio.run(backend.canvas_courses())["courses"]] == [2, 1]
