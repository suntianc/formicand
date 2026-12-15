"""Bounded archive and media operations shared by the two attachment readers."""
import base64
import gzip
import io
import json
import math
import os
import shutil
import stat
import subprocess
import tarfile
import tempfile
import zipfile
from contextlib import contextmanager
from pathlib import Path, PurePosixPath

EXPANDED = 128 * 1024 * 1024
MEMBER = 25 * 1024 * 1024
MAX_MEMBERS = 2048
MAX_PIXELS = 50_000_000


def check_members(items):
    if len(items) > MAX_MEMBERS or sum(entry.file_size for entry in items) > EXPANDED:
        raise ValueError("文档解压后过大或包含太多文件")


def safe_name(name):
    clean = name.rstrip("/")
    if (not clean or len(name) > 1024 or "\\" in name or ":" in name or
            any(ord(char) < 32 for char in name) or
            any(part in ("", ".", "..") for part in clean.split("/"))):
        raise ValueError("压缩包包含不安全的文件名")
    return clean


@contextmanager
def archive_members(path):
    """Enumerate first. Never extract a directory, follow links or use an archive path on disk."""
    files = {}
    if path.lower().endswith(".zip"):
        with zipfile.ZipFile(path) as archive:
            check_members(archive.infolist())
            entries = {}
            for info in archive.infolist():
                if info.filename == "./" and info.is_dir():
                    continue
                name = safe_name(info.filename.removeprefix("./"))
                if info.flag_bits & 1 or stat.S_ISLNK(info.external_attr >> 16):
                    raise ValueError("压缩包包含加密文件或符号链接")
                if not info.is_dir():
                    if name in files:
                        raise ValueError("压缩包包含重名文件")
                    files[name] = info.file_size
                    entries[name] = info
            yield files, lambda name: archive.open(entries[name])
        return
    # Bound actual decompressed bytes, including padding, PAX records and sparse files.
    with gzip.open(path, "rb") as source, tempfile.TemporaryFile() as raw:
        while True:
            data = source.read(1024 * 1024)
            if not data:
                break
            if raw.tell() + len(data) > EXPANDED:
                raise ValueError("压缩包解压后过大")
            raw.write(data)
        raw.seek(0)
        with tarfile.open(fileobj=raw, mode="r:") as archive:
            total = 0
            entries = {}
            for index, info in enumerate(archive):
                total += info.size
                if index >= MAX_MEMBERS or total > EXPANDED or info.size < 0:
                    raise ValueError("压缩包解压后过大或包含太多文件")
                if info.name in (".", "./") and info.isdir():
                    continue
                name = safe_name(info.name.removeprefix("./"))
                if info.isdir():
                    continue
                if not info.isreg() or info.issparse() or name in files:
                    raise ValueError("压缩包包含特殊文件、链接或重名文件")
                files[name] = info.size
                entries[name] = info
            yield files, lambda name: archive.extractfile(entries[name])


def archive_read(path, entry, read, start=0):
    with archive_members(path) as (files, open_entry):
        if not entry:
            return {"text": "\n".join(f"{name}\t{size} B" for name, size in files.items()),
                    "entries": [{"name": name, "size": size} for name, size in list(files.items())[start:start+100]],
                    "count": len(files)}
        name = safe_name(entry)
        if name not in files:
            raise ValueError("压缩包内没有这个文件")
        if files[name] > MEMBER:
            raise ValueError("单个压缩文件展开后超过 25 MB")
        suffix = PurePosixPath(name).suffix.lower()
        if suffix in (".zip", ".gz", ".tgz"):
            raise ValueError("不展开嵌套压缩包")
        if len(suffix) > 24 or not suffix.isascii() or (suffix and not suffix[1:].isalnum()):
            suffix = ""
        with open_entry(name) as stream:
            data = stream.read(MEMBER + 1)
        if len(data) != files[name]:
            raise ValueError("压缩文件大小不符")
        with tempfile.TemporaryDirectory() as directory:
            selected = Path(directory, "member" + suffix)
            selected.write_bytes(data)
            return {**read(str(selected)), "entry": name}


def pixels(data):
    return {"image": base64.b64encode(data).decode("ascii"), "mimeType": "image/png"}


def read_image(path, thumbnail=False):
    from PIL import Image, ImageOps
    if path.lower().endswith((".heic", ".heif")):
        from pillow_heif import register_heif_opener
        register_heif_opener()
    with Image.open(path) as image:
        if image.width * image.height > MAX_PIXELS:
            raise ValueError("图片尺寸过大")
        edge = 256 if thumbnail else 2048
        image.thumbnail((edge, edge))
        frame = ImageOps.exif_transpose(image).convert("RGBA")
        frame.info.clear()
        output = io.BytesIO()
        frame.save(output, "PNG")
        return pixels(output.getvalue())


def legacy_office(path, read):
    executable = shutil.which("soffice") or shutil.which("libreoffice")
    if not executable:
        for candidate in ("/Applications/LibreOffice.app/Contents/MacOS/soffice",
                          os.path.join(os.environ.get("ProgramFiles", ""), "LibreOffice", "program", "soffice.exe")):
            if os.path.isabs(candidate) and os.path.isfile(candidate):
                executable = candidate
                break
    if not executable:
        raise ValueError("读取 DOC、XLS 或 PPT 需要本机安装 LibreOffice")
    with tempfile.TemporaryDirectory() as folder:
        profile = Path(folder, "profile")
        user = profile / "user"
        user.mkdir(parents=True)
        (user / "registrymodifications.xcu").write_text(
            '<oor:items xmlns:oor="http://openoffice.org/2001/registry">'
            '<item oor:path="/org.openoffice.Office.Common/Security/Scripting">'
            '<prop oor:name="MacroSecurityLevel" oor:op="fuse"><value>3</value></prop>'
            '</item></oor:items>', encoding="utf8")
        # Keep the original and its directory out of the conversion profile.
        suffix = Path(path).suffix.lower()
        target = suffix[1:] + "x"
        source = Path(folder, "document" + suffix)
        shutil.copyfile(path, source)
        subprocess.run([executable, "-env:UserInstallation=" + profile.as_uri(),
                        "--headless", "--norestore", "--nodefault", "--nolockcheck",
                        "--convert-to", target, "--outdir", folder, str(source)],
                       cwd=folder, capture_output=True, timeout=20, check=True)
        converted = source.with_suffix("." + target)
        if not converted.exists() or converted.stat().st_size > EXPANDED:
            raise ValueError("Office 文件无法转换或转换后过大")
        return read(str(converted))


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
