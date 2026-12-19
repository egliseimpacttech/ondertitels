from backend.vtt_generator import generate_vtt


def test_generate_vtt_skips_ellipsis_only_cues(tmp_path):
    output_path = tmp_path / "subtitles.vtt"
    segments = [
        {"start": 522.0, "end": 544.0, "text": "..."},
        {"start": 544.0, "end": 546.0, "text": "spoken words"},
    ]

    generate_vtt(
        segments,
        {"original": ["...", "spoken words"]},
        output_path,
    )

    content = output_path.read_text(encoding="utf-8")
    assert "..." not in content
    assert "spoken words" in content
    assert "00:08:42.000 --> 00:09:04.000" not in content


def test_generate_vtt_skips_ellipsis_translation_and_falls_back_to_original(tmp_path):
    output_path = tmp_path / "subtitles.vtt"

    generate_vtt(
        [{"start": 0.0, "end": 1.0, "text": "original words"}],
        {"nl": ["..."]},
        output_path,
    )

    content = output_path.read_text(encoding="utf-8")
    assert "..." not in content
    assert "original words" in content


def test_generate_vtt_skips_cue_when_all_lines_are_ellipsis(tmp_path):
    output_path = tmp_path / "subtitles.vtt"

    generate_vtt(
        [{"start": 0.0, "end": 1.0, "text": "..."}],
        {"nl": ["..."], "en": ["…"]},
        output_path,
    )

    content = output_path.read_text(encoding="utf-8")
    assert "WEBVTT" in content
    assert "-->" not in content
