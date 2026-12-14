# pi-tape-theme

**tape** is a Charm-flavoured skin for [pi](https://pi.dev).

- **Tape layout:** a header tape (pi · project · branch) and an editor status tape (model · thinking · ctx% · cost), with labels cut into a `╱` hatch.
- **Working signal:** there's no spinner row. While the agent runs, a charple→dolly shimmer sweeps the hatch above the editor. When idle, the hatch is grey.
- **Mono look:** the body is greyscale, and tool rows take one line each with right-aligned stats. Color only carries meaning: pink for errors and removed lines, mint for added lines.

## Install

```bash
pi install git:github.com/nervous-fish/pi-tape-theme
```

The extension switches to the bundled `tape` theme on start.

## Commands

- `/tape` turns the skin on or off.
- `/tape input [classic|rail|prompt|frame|ticket]` switches the input box style. Run it without a name to cycle through the styles.

## License

MIT
