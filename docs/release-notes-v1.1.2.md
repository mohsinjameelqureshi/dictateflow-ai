# DictateFlow AI 1.1.2

DictateFlow no longer types into password fields, and the first dictation after
Windows starts is no longer lost.

Windows 10 and 11, 64-bit. Upgrades in place - your history, dictionary,
transforms, settings and API keys all carry over.

Version 1.1.1 was never published, so this includes everything since 1.1.0.

## Password fields are off limits

Press your dictation shortcut in a password field and the widget now says
**"Off in password fields"**. Recording stops, and nothing is sent, saved or
typed.

The cursor is checked again just before the text goes in. If you move to a
password field while a clip is still being transcribed, nothing is typed there,
and the transcript is kept in Dictation where you can copy it.

Transforms follow the same rule. They will not read a password field, and will
not paste into one. If you move to one while a transform is running, your
original text is left on the clipboard so you can paste it back yourself.

This works wherever the app underneath tells Windows that a field holds a
password. Browsers and standard Windows controls do. Two cases it cannot see:
an app that draws its own text boxes, and a password you have revealed with a
"show" button, which becomes an ordinary text field.

## More reliable recording

- Pressing the shortcut before the widget had finished loading, such as right
  after signing in to Windows, could lose the recording. The app now holds the
  command until the widget is ready.
- A quick tap no longer opens the microphone after you have already let go.
- The widget puts itself back on top each time it appears, so it is not left
  behind the taskbar after Windows starts.

## Recent issues

A new button in the title bar lists the latest 20 dictation and transform
problems with the full explanation, instead of the few words that fit in the
widget. The list stays in memory and is cleared when you quit.

## Also in this release

- If a transform fails and your original text cannot be pasted back, it is now
  left on the clipboard instead of being replaced by what you had copied before.
- Pressing `Esc` just as a transform finishes no longer lets the result through.
- Redesigned microphone and engine menus in the title bar, and a cleaner set of
  actions on each dictation.
- Clearer messages when a dictionary entry or transform cannot be saved.

## Install

1. Download `dictateflow-ai.exe` below.
2. Quit DictateFlow AI from the tray if it is running.
3. Run the installer. It installs per-user and does not ask for administrator
   rights.
4. SmartScreen will warn you. See below.

## This installer is not code signed

A certificate costs a few hundred dollars a year, which is not justified for a
personal project. So Windows SmartScreen shows:

> **Windows protected your PC**
> Microsoft Defender SmartScreen prevented an unrecognised app from starting.

Click **More info**, then **Run anyway**.

That warning means "nobody has paid to vouch for this file", not "this file is
known to be malicious". If you would rather not take that on faith, verify the
download:

```
SHA256  6D19FBAF5B7BB41F9D4EEEAD06262DA28B5DE406BA91D36C23C2D7780C507975
```

```powershell
Get-FileHash .\dictateflow-ai.exe -Algorithm SHA256
```

Or build it yourself from source. It takes about five minutes.

Known limitations and full details are in the
[README](https://github.com/mohsinjameelqureshi/dictateflow-ai#known-limitations).

MIT licensed.
