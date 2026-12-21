#!/usr/bin/env python3
"""Read a bounded section of local media. Never modify the original."""
import base64
import json
import math
import os
import shutil
import subprocess
import sys
from pathlib import Path

MAX_PIXELS = 50_000_000


def pixels(data):
    return {"image": base64.b64encode(data).decode("ascii"), "mimeType": "image/png"}


def media_binary(name):
    binary = shutil.which(name)
    if not binary:
        raise ValueError("读取音视频需要本机安装 FFmpeg（含 ffprobe）")
    return binary


def read_media(path, opts):
    start = float(opts.get("time", 0))
    if not math.isfinite(start) or not 0 <= start <= 86400:
        raise ValueError("时间点须为 0 到 86400 秒")
    suffix = Path(path).suffix.lower()
    # Select container readers explicitly. Never let an uploaded playlist resolve other URLs.
    fmt = {".mp3": "mp3", ".wav": "wav", ".webm": "matroska"} .get(suffix, "mov")
    source = ["-v", "error", "-protocol_whitelist", "file", "-f", fmt]
    inspected = subprocess.run([media_binary("ffprobe"), *source, "-show_entries",
                                "format=duration:stream=codec_type,codec_name,width,height,duration",
                                "-of", "json", path], check=True, capture_output=True, timeout=8)
    media = json.loads(inspected.stdout)
    streams = media.get("streams", [])
    duration = float(media.get("format", {}).get("duration", 0))
    if not math.isfinite(duration) or duration < 0:
        raise ValueError("音视频时长异常")
    if duration and start >= duration:
        raise ValueError("时间点超出文件时长")
    has_audio = any(item["codec_type"] == "audio" for item in streams)
    video = next((item for item in streams if item["codec_type"] == "video"), None)
    result = {"duration": duration, "time": start, "audio": has_audio,
              "text": f"{duration:.2f} s · " + " / ".join(str(s.get("codec_name", "")) for s in streams)}
    ffmpeg = [media_binary("ffmpeg"), "-nostdin", *source, "-threads", "2",
              "-ss", str(start), "-i", path]
    if opts.get("transcribe"):
        if not has_audio:
            raise ValueError("文件没有音轨")
        model_path = os.environ.get("FORMICAND_WHISPER_MODEL")
        if not model_path or not os.path.isabs(model_path) or not os.path.isfile(model_path):
            raise ValueError("转写需要本地 Whisper 模型，请设置 FORMICAND_WHISPER_MODEL")
        from pywhispercpp.model import Model
        import numpy as np
        audio = subprocess.run([*ffmpeg, "-t", "60", "-vn", "-ac", "1", "-ar", "16000",
                                "-f", "f32le", "pipe:1"], capture_output=True, check=True, timeout=15)
        model = Model(model_path, n_threads=4, print_progress=False, print_realtime=False,
                      redirect_whispercpp_logs_to=None)
        segments = model.transcribe(np.frombuffer(audio.stdout, dtype=np.float32).copy(), language="auto")
        result["text"] = "\n".join(
            f"[{start+s.t0/100:.2f}–{start+s.t1/100:.2f} s] {s.text.strip()}" for s in segments)
        if start + 60 < duration:
            result["nextTime"] = start + 60
    elif opts.get("render"):
        if not video:
            raise ValueError("文件没有视频画面")
        if video.get("width", 0) * video.get("height", 0) > MAX_PIXELS:
            raise ValueError("视频画面尺寸过大")
        frame = subprocess.run([*ffmpeg, "-frames:v", "1", "-an", "-vf",
                                "scale=1280:1280:force_original_aspect_ratio=decrease",
                                "-f", "image2pipe", "-vcodec", "png", "pipe:1"],
                               check=True, capture_output=True, timeout=15)
        if not frame.stdout:
            raise ValueError("此时间点没有可用画面")
        result.update(pixels(frame.stdout))
    return result


path, offset, limit, options = sys.argv[1:]
offset, limit = int(offset), min(int(limit), 20000)
try:
    result = read_media(path, json.loads(options))
    if "text" in result:
        text = result["text"]
        result.update(text=text[offset:offset+limit], offset=offset,
                      nextOffset=offset+limit if offset+limit < len(text) else None)
    print(json.dumps(result, ensure_ascii=False))
except Exception as error:
    if isinstance(error, ImportError):
        reason = "缺少本机解析依赖 " + str(error.name)
    elif isinstance(error, ValueError) and not isinstance(error, UnicodeError):
        reason = str(error)[:240]
    else:
        reason = "文件损坏、格式不匹配或本机解析工具不可用"
    print(json.dumps({"error": "附件读取失败：" + reason + "。原文件已保留。"}, ensure_ascii=False))
    sys.exit(1)
