// Shared by the browser reader and the document JavaScript in the standalone PDF.
class TerminalKeys {
    constructor(send, showModifiers) {
        this.send = send;
        this.showModifiers = showModifiers;
        this.ctrl = this.alt = false;
        this.sequences = {
            Esc: "\x1b", Tab: "\t", Enter: "\r", Backspace: "\x7f",
            Up: "\x1b[A", Down: "\x1b[B", Right: "\x1b[C", Left: "\x1b[D",
            Home: "\x1b[H", End: "\x1b[F", PgUp: "\x1b[5~", PgDn: "\x1b[6~",
        };
    }

    press(key) {
        if (key === "Ctrl" || key === "Alt") {
            if (key === "Ctrl") this.ctrl = !this.ctrl;
            else this.alt = !this.alt;
            this.showModifiers(this.ctrl, this.alt);
        } else {
            this.stroke(this.sequences[key] || key);
        }
    }

    stroke(text) {
        if (this.ctrl || this.alt) {
            const modifier = 1 + (this.alt ? 2 : 0) + (this.ctrl ? 4 : 0);
            const cursor = /^\x1b\[([ABCDHF])$/.exec(text);
            const page = /^\x1b\[([56])~$/.exec(text);
            if (cursor) text = "\x1b[1;" + modifier + cursor[1];
            else if (page) text = "\x1b[" + page[1] + ";" + modifier + "~";
            else {
                if (this.ctrl && text.length === 1) {
                    const aliases = { " ": "@", "2": "@", "3": "[", "4": "\\", "5": "]",
                        "6": "^", "7": "_", "8": "?", "/": "_", "-": "_" };
                    const key = aliases[text] || text.toUpperCase();
                    if (key === "?") text = "\x7f";
                    else if (key >= "@" && key <= "_") text = String.fromCharCode(key.charCodeAt(0) & 31);
                }
                if (this.alt) text = "\x1b" + text;
            }
            this.ctrl = this.alt = false;
            this.showModifiers(false, false);
        }
        this.send(text);
    }
}
