"""Build the x86 guest as a one-page PDF with embedded kernel and initramfs."""
import gzip
import hashlib
import io
import os
from pathlib import Path
import stat
import subprocess
import tarfile
import tempfile

from pdfrw import PdfArray, PdfDict, PdfName, PdfString, PdfWriter

CACHE = Path("build/ish-x86")
RELEASE = "3.23.8"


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


def initramfs(rootfs):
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
            entry(name, kind | item.mode, data, item.uid, item.gid)
    entry("dev/console", stat.S_IFCHR | 0o600, major=5, minor=1)
    entry("init", stat.S_IFREG | 0o755, Path("reader/init").read_bytes())
    entry("TRAILER!!!", 0)
    return gzip.compress(archive.getvalue(), mtime=0)


def attachment(name, data):
    stream = PdfDict(Type=PdfName.EmbeddedFile, stream=data.decode("latin1"))
    return PdfDict(Type=PdfName.Filespec, F=PdfString.encode(name), EF=PdfDict(F=stream))


def main():
    CACHE.mkdir(parents=True, exist_ok=True)
    kernel = download("bzImage", "https://i.copy.sh/buildroot-bzimage68.bin",
                      "507a759c70ab7a490a233be454d0b5b88bc667956a410b531cb4edc091e2eb1c")
    rootfs = download("rootfs.tar.gz",
                      f"https://dl-cdn.alpinelinux.org/alpine/v3.23/releases/x86/alpine-minirootfs-{RELEASE}-x86.tar.gz",
                      "2e8ba8a8801fb74cd0d32ab8ba8bae3f6ba9f271ed6a086f5ce4cb0226ee4ed4")
    assets = {"bzImage": kernel.read_bytes(), "initrd.gz": initramfs(rootfs)}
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
