"""Build the x86 guest as a one-page PDF with embedded kernel and initramfs."""
import base64
import gzip
import hashlib
import io
import json
import os
from pathlib import Path
import stat
import subprocess
import tarfile
import tempfile

from pdfrw import PdfArray, PdfDict, PdfName, PdfString, PdfWriter

CACHE = Path("build/ish-x86")
RELEASE = "3.23.8"


def release_info():
    release = json.loads((Path(__file__).resolve().parents[1] / "version.json").read_text())
    version, code = release["version"], str(release["versionCode"])
    return PdfDict(indirect=True, Producer=PdfString.encode(f"LinuxPDF {version} (build {code})"),
                   LinuxPDFVersion=PdfString.encode(version), LinuxPDFVersionCode=PdfString.encode(code))


def download(name, url, sha256):
    path = CACHE / name
    if path.exists() and hashlib.sha256(path.read_bytes()).hexdigest() == sha256:
        return path
    with tempfile.TemporaryDirectory(dir=CACHE) as tmp:
        incoming = Path(tmp) / name
        subprocess.run(["curl", "-fLsS", "--retry", "2", "-o", incoming, url], check=True)
        if hashlib.sha256(incoming.read_bytes()).hexdigest() != sha256:
            raise ValueError(f"SHA-256 mismatch for {url}")
        os.replace(incoming, path)
    return path


def initramfs(rootfs, init=Path("reader/init"), *, compressed=True, console_device=(5, 1), exchange=None):
    archive = io.BytesIO()
    inode = 0

    def entry(name, mode, data=b"", uid=0, gid=0, major=0, minor=0):
        nonlocal inode
        inode += 1
        name = name.encode() + b"\0"
        fields = (inode, mode, uid, gid, 1, 0, len(data), 0, 0, major, minor, len(name), 0)
        archive.write(b"070701" + "".join(f"{n:08x}" for n in fields).encode() + name)
        archive.write(bytes(-archive.tell() % 4))
        archive.write(data)
        archive.write(bytes(-archive.tell() % 4))

    # The network reader's kernel also unpacks a built-in Buildroot tree at /.
    # Stage Alpine separately so no uClibc binaries or libraries reach its disk.
    for directory in ("alpine", "bin", "lib", "dev"):
        entry(directory, stat.S_IFDIR | 0o755)
    entry("bin/busybox", stat.S_IFLNK | 0o777, b"/alpine/bin/busybox")
    entry("lib/ld-musl-i386.so.1", stat.S_IFLNK | 0o777, b"/alpine/lib/ld-musl-i386.so.1")
    with tarfile.open(rootfs) as tar:
        for item in tar:
            name = item.name.removeprefix("./")
            if name in (".", "", "dev/console", "init"):
                continue
            data = b""
            if item.isdir():
                kind = stat.S_IFDIR
            elif item.issym():
                kind, data = stat.S_IFLNK, item.linkname.encode()
            elif item.isfile() or item.islnk():
                kind, data = stat.S_IFREG, tar.extractfile(item).read()
            else:
                raise ValueError(f"Unexpected rootfs entry: {name}")
            entry("alpine/" + name, kind | item.mode, data, item.uid, item.gid)
    # Keep the offline runtime last on musl's search path. Libraries installed
    # by apk later take precedence and remain entirely under package management.
    runtime_dir = "alpine/usr/lib/linuxpdf"
    entry(runtime_dir, stat.S_IFDIR | 0o755)
    entry("alpine/etc/ld-musl-i386.path", stat.S_IFREG | 0o644,
          b"/lib:/usr/local/lib:/usr/lib:/usr/lib/linuxpdf\n")
    for package, digest in [
        ("libgcc-15.2.0-r2.apk", "ffd1f0472d36b8178499769235f83204421f905515ecf3726f919503254ec259"),
        ("libstdc++-15.2.0-r2.apk", "d3dfff6eeadf9d93c1348433c2afed6a3fc895f5516c46bc39b9df00cff31278"),
    ]:
        runtime = download(package, f"https://dl-cdn.alpinelinux.org/alpine/v3.23/main/x86/{package}", digest)
        with tarfile.open(runtime, ignore_zeros=True) as tar:
            for member in tar:
                if Path(member.name).parent != Path("usr/lib"):
                    continue
                dest = f"{runtime_dir}/{Path(member.name).name}"
                if member.issym():
                    entry(dest, stat.S_IFLNK | member.mode, member.linkname.encode())
                elif member.isfile():
                    entry(dest, stat.S_IFREG | member.mode, tar.extractfile(member).read())
    major, minor = console_device
    entry("dev/console", stat.S_IFCHR | 0o600, major=major, minor=minor)
    entry("init", stat.S_IFREG | 0o755, Path("reader/disk-init").read_bytes())
    entry("alpine/sbin/linuxpdf-init", stat.S_IFREG | 0o755, init.read_bytes())
    if exchange:
        entry("alpine/sbin/linuxpdf-exchange", stat.S_IFREG | 0o755, exchange.read_bytes())
    entry("TRAILER!!!", 0)
    return gzip.compress(archive.getvalue(), mtime=0) if compressed else archive.getvalue()


def attachment(name, data):
    stream = PdfDict(Type=PdfName.EmbeddedFile, stream=data.decode("latin1"))
    return PdfDict(Type=PdfName.Filespec, F=PdfString.encode(name), EF=PdfDict(F=stream))


def system_disk():
    """Store only the nonzero 4 KiB blocks of a freshly formatted 512 MiB disk."""
    size = 512 * 1024 * 1024
    blocks = []
    with tempfile.TemporaryDirectory(dir=CACHE) as tmp:
        path = Path(tmp) / "alpine.ext2"
        with path.open("wb") as output:
            output.truncate(size)
        subprocess.run(["mke2fs", "-q", "-F", "-t", "ext2", "-b", "4096", "-i", "16384", "-m", "0",
                        "-L", "Alpine", str(path)], check=True)
        with path.open("rb") as disk:
            zero = bytes(4096)
            for offset in range(0, size, len(zero)):
                block = disk.read(len(zero))
                if block != zero:
                    blocks.append([offset, base64.b64encode(block).decode("ascii")])
    return {"size": size, "blocks": blocks}


def guest_images():
    CACHE.mkdir(parents=True, exist_ok=True)
    kernel = download("bzImage", "https://i.copy.sh/buildroot-bzimage68.bin",
                      "507a759c70ab7a490a233be454d0b5b88bc667956a410b531cb4edc091e2eb1c")
    rootfs = download("rootfs.tar.gz",
                      f"https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/x86/alpine-minirootfs-{RELEASE}-x86.tar.gz",
                      "2e8ba8a8801fb74cd0d32ab8ba8bae3f6ba9f271ed6a086f5ce4cb0226ee4ed4")
    return kernel, rootfs


def main():
    kernel, rootfs = guest_images()
    assets = {"bzImage": kernel.read_bytes(), "initrd.gz": initramfs(rootfs),
              "system-disk.json": json.dumps(system_disk(), separators=(",", ":")).encode()}
    bios_url = "https://raw.githubusercontent.com/copy/v86/3d290f2/bios"
    for name, digest in [
        ("seabios.bin", "73e3f359102e3a9982c35fce98eb7cd08f18303ac7f1ba6ebfbe6cdc1c244d98"),
        ("vgabios.bin", "a4bc0d80cc3ca028c73dafa8fee396b8d054ce87ebd8abfbd31b06b437607880"),
    ]:
        assets[name] = download(name, f"{bios_url}/{name}", digest).read_bytes()
    font = PdfDict(Type=PdfName.Font, Subtype=PdfName.Type1, BaseFont=PdfName.Helvetica)
    page = PdfDict(Type=PdfName.Page, MediaBox=PdfArray([0, 0, 720, 440]),
                   Resources=PdfDict(Font=PdfDict(F1=font)))
    page.Contents = PdfDict(stream=(
        "BT /F1 20 Tf 24 404 Td (LinuxPDF   /   Alpine x86) Tj ET\n"
        "0.08 g 24 32 672 352 re f 1 g\n"
        "BT /F1 12 Tf 42 352 Td (Open this PDF in the LinuxPDF network reader.) Tj ET"))
    terminal = PdfDict(Type=PdfName.Annot, Subtype=PdfName.Widget, FT=PdfName.Tx,
                       T=PdfString.encode("linuxpdf.x86.terminal"), Ff=1,
                       Rect=PdfArray([24, 32, 696, 384]), indirect=True)
    page.Annots = PdfArray([terminal])
    writer = PdfWriter()
    writer.addpage(page)
    writer.trailer.Info = release_info()
    catalog = writer.trailer.Root
    catalog.AcroForm = PdfDict(Fields=page.Annots)
    names = PdfArray()
    for name, data in assets.items():
        names.extend([PdfString.encode(name), attachment(name, data)])
    catalog.Names = PdfDict(EmbeddedFiles=PdfDict(Names=names))
    target = Path("out/ish-x86.pdf")
    target.parent.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        pdf = Path(tmp) / target.name
        writer.write(str(pdf))
        os.replace(pdf, target)
    print(target)


if __name__ == "__main__":
    main()
