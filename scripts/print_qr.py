#!/usr/bin/env python3
import sys

try:
    import qrcode
except ImportError:
    print("(qrcode package not installed in .venv)")
    sys.exit(0)


def main() -> None:
    if len(sys.argv) < 2 or not sys.argv[1].strip():
        sys.exit(0)
    url = sys.argv[1].strip()
    qr = qrcode.QRCode(border=2)
    qr.add_data(url)
    qr.make(fit=True)
    qr.print_ascii(invert=True)


if __name__ == "__main__":
    main()
