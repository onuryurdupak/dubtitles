# dubtitles

Subtitles in a dubbed language are often translated from the original script, so they don't match the dub you hear. Dubtitles listens to the dubbed audio while an episode plays, transcribes it on your Mac, and shows the result as normal timed subtitles that match what is actually said. It works with any language the transcription model supports, for example German, Spanish, French, Turkish or Japanese.

![Subtitles transcribed from the dub, shown over the video](Readme/subtitles-on-video.png)

Everything runs locally: a Chrome extension records and displays, and a companion program separates the voices from music and effects ([Demucs](https://github.com/adefossez/demucs)) and transcribes them ([Whisper large-v3](https://github.com/openai/whisper) via [MLX](https://github.com/ml-explore/mlx-examples)). Nothing is sent to an online service, and nothing costs money.

## Requirements

- **A Mac with Apple Silicon (M1 or newer) for recording and transcribing.** The transcription runs on Apple's MLX framework, so recording works only on Apple Silicon Macs. Intel Macs, Windows and Linux can't record.
- **Watching on another computer** (Windows, Linux or another Mac) only needs Chrome and the extension. Export subtitles on the Mac and import them there; see [Watching on another device](#watching-on-another-device).
- **Google Chrome 116 or newer.** Other Chromium-based browsers may work but are untested.
- **[Homebrew](https://brew.sh)**, to install `ffmpeg` and `uv`. `uv` installs the right Python version by itself.
- **About 4 GB of free disk space** for the AI models, plus an internet connection the first time they download.

## Setup

1. Install the tools. Open Terminal and run:

   ```bash
   brew install ffmpeg uv
   ```

   Installing Homebrew also installs Apple's Command Line Tools, which include `git` and `make`. If `git --version` says they are missing, install them with `xcode-select --install`.

2. Download the code. Pick the folder it should go in, for example your home folder, and clone the repository there over HTTPS:

   ```bash
   git clone https://github.com/onuryurdupak/dubtitles.git
   ```

   or over SSH, if you have an SSH key set up on GitHub:

   ```bash
   git clone git@github.com:onuryurdupak/dubtitles.git
   ```

   Either way this creates a `dubtitles` folder. Without `git`, you can also click **Code** › **Download ZIP** on the GitHub page and unzip it, but then updating means downloading it again.

3. Go into that folder. All later commands in this README are run from here unless they say otherwise:

   ```bash
   cd dubtitles
   ```

4. Start the companion. It runs in the background, so you can close the Terminal window. The first transcription downloads the AI models.

   ```bash
   make start
   ```

   Stop it with `make stop`. It doesn't start again by itself after a restart of the Mac, so run `make start` again then. Running `make start` while it is already running does nothing. When it isn't running, the Dubtitles panel and the library show **Run the companion app**, because your saved subtitles and recording need it.

   To run it in the foreground instead and see its output in the Terminal window, run `cd companion` and then `uv run dubtitles serve`, and stop it with Ctrl-C.

5. Load the extension: open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and pick the `extension` folder inside the `dubtitles` folder. Reload any streaming tabs that were already open.

   The extension always gets the ID `bmllomfcalgbipbklfanambicnajkiio`, and the companion only accepts requests from that ID, so other extensions and websites can't read or change your subtitles. If you change the `key` in `extension/manifest.json`, start the companion with `DUBTITLES_EXTENSION_ID=<new id> make start`.

### Updating

From the `dubtitles` folder, get the latest code and restart the companion:

```bash
git pull
```

```bash
make stop
```

```bash
make start
```

Then open `chrome://extensions` and click the reload arrow on the Dubtitles card, and reload any streaming tabs that were already open. Your subtitles are kept, because they are stored outside the repository (see [Where files go](#where-files-go)).

## Usage

Click the Dubtitles icon to open its panel:

<table>
  <tr>
    <td align="center"><img src="Readme/popup-off.png" width="200" alt="Panel when Dubtitles is off for the site"><br>Off for this site</td>
    <td align="center"><img src="Readme/popup-recording.png" width="200" alt="Panel while recording"><br>Recording</td>
    <td align="center"><img src="Readme/popup-transcribing.png" width="200" alt="Panel while transcribing"><br>Transcribing</td>
    <td align="center"><img src="Readme/popup-showing.png" width="200" alt="Panel showing subtitles"><br>Showing subtitles</td>
  </tr>
</table>

- **On/off toggle, per site.** The switch applies to the site you are on, for example disneyplus.com, and is remembered for that site. Each site starts off. The Dubtitles icon is green on sites where it is on and gray elsewhere. When on, Dubtitles shows its subtitles for the episode you are watching. Any part of the episode that has no subtitles yet is recorded while it plays and transcribed in the background, one minute at a time, so the subtitles for what you just watched appear within about half a minute. Partly transcribed episodes show subtitles for every part that is done, wherever you jump to. An episode counts as done once 99% of it is covered. When off, Dubtitles does nothing on that site.
- **Active in this tab.** Shown when Dubtitles is on for the site. Turn it off to pause Dubtitles in just this tab: no subtitles and no recording there, and its icon turns gray. It stays paused until you turn it back on or close the tab.
- **Spoken language.** Pick the language of the audio you are watching in. The choice is remembered. Each language is kept separately, so switching languages never overwrites subtitles recorded in another one.
- **Play sound while recording.** Turn it off to record silently, for example when leaving episodes playing on their own. It only affects the tab being recorded, and only while it records.
- **Status.** Shows whether Dubtitles is recording, transcribing or showing subtitles, and how much of the episode is covered. If it shows **Finding the place in the episode**, move the mouse over the video so the player shows its progress bar; until Dubtitles has read the position there, it shows no subtitles and records nothing. Only one tab can be recorded at a time, so another tab that needs recording shows **Recording in another tab** while the other one records.

  Some platforms, such as Disney+, don't always open an episode at the same page address. When nothing is saved under the address, Dubtitles reads the show, season and episode from the player during the first 30 seconds of playback and looks for them in your library and imports. Recording starts right away meanwhile. If the episode is found, its subtitles are shown, and what was just recorded is added to it, or dropped if that part was already there. If not, the episode is saved as a new one.
- **Delete subtitles for this episode.** Removes the episode's subtitles in the selected language, for example if they look wrong. With Dubtitles on, the episode is recorded again as you watch.
- **Your subtitles library.** Opens a page listing everything you have, searchable by show name. Each show appears once with its platform, languages and recorded episodes, for example `S3 E1–23`. Click a show to see its episodes, how much of each is covered, and a link to open it. Season and episode numbers and episode titles are read from the player page when the platform shows them; otherwise the episode is listed by its title. For an older episode without them, click **Open** and let it play for a few seconds. For each episode, **View** shows the full transcript with timestamps (and can download it as an `.srt` file), **Show in Finder** opens the folder with the episode's `.srt` file, and **Delete** removes those subtitles. **Show in Finder** is only there for subtitles saved on this Mac, and needs the companion running; imported subtitles are kept inside the browser, so they have no file to show. At the bottom of the page, **Download diagnostic log** saves a log for troubleshooting; it can contain page addresses but no subtitles.

<p align="center"><img src="Readme/popup-paused.png" width="230" alt="Panel when Dubtitles is paused in this tab"><br><em>Paused in one tab with "Active in this tab"</em></p>

### Your subtitles library

![The library, grouped by show with season and episode ranges](Readme/library.png)

Click **View** on an episode to read its transcript or download it as an `.srt` file:

![Transcript view with timestamps](Readme/transcript.png)

Turn off the platform's own subtitles while using Dubtitles.

![Dubtitles icon states](Readme/icon-states.png)

Chrome only allows recording a tab after you have clicked the Dubtitles icon in that tab. If recording is needed and that hasn't happened yet, the icon shows an amber **!** and opening the panel once starts it. After that, Dubtitles keeps recording missing parts in that tab, including the next episodes when autoplay moves on. While recording, the icon shows a red **REC**, and the Mac is kept from idle sleep (keep the lid open). Recording pauses after 10 minutes without playback, for example at an "Are you still watching?" prompt.

Subtitles for a local video or audio file can be made without the extension. Run it from the `companion` folder; the `.srt` file is saved next to the video:

```bash
cd companion
uv run dubtitles file /path/to/episode.mp4 --language de
```

### Watching on another device

1. On the Mac, open **Your subtitles library** and click **Export all**. This saves one `.json` file with all your subtitles.
2. Copy the file to the other computer yourself, for example with a USB stick.
3. On the other computer, install Chrome, download the code as in [Setup](#setup) step 2 (`git clone`, or **Download ZIP** on the GitHub page), and load the extension the same way as in step 5 (`chrome://extensions`, **Developer mode**, **Load unpacked**, pick the `extension` folder). The companion is not needed there, so skip the other steps.
4. Open **Your subtitles library**, click **Import…** and pick the file.
5. Turn Dubtitles on for the streaming site and play the episode. The imported subtitles appear as usual. Nothing is recorded on that computer.

<p align="center"><img src="Readme/popup-imported.png" width="230" alt="Panel showing imported subtitles on a computer without the companion"><br><em>Imported subtitles on a computer without the companion</em></p>

Imported subtitles are found by the episode's page address, or by its show, season and episode when the platform opens it at another address. Episodes saved without season and episode numbers can only be found by their address. Importing again replaces earlier imports of the same episodes instead of adding duplicates. The export file is for moving subtitles between your own devices only; see [Disclaimer](#disclaimer).

### Where files go

- **Recordings** are kept in the system's temporary folder only until they are transcribed, then deleted.
- **Subtitles** are stored in `~/Library/Application Support/dubtitles`.
- **Imported subtitles** are stored inside the browser extension's own storage.
- **The companion's log**, when started with `make start`, is `~/Library/Logs/dubtitles/companion.log`. When a recording stops, it says why, for example "inside the part already recorded" or "tab closed".
- **The extension's diagnostic log** is kept inside the browser extension's own storage (its most recent 2,000 entries) and only leaves it when you click **Download diagnostic log** in the library.

None of these are inside the repository.

The screenshots in this README use made-up shows and sample dialogue.

## Disclaimer

Read these warnings before using Dubtitles.

- **Personal use only.** Dubtitles is meant for private, personal use, for example to help you learn a language with content you are entitled to watch.
- **Do not distribute what it produces.** Recorded audio, generated subtitles and export files contain copyrighted material belonging to the rights holders of the show. Do not share, upload, publish or sell them. Use exports only to move subtitles between your own devices.
- **Streaming services' terms.** The terms of service of Netflix, Disney+, YouTube and other platforms generally prohibit recording their content or using automated tools with their service. Using Dubtitles may break your agreement with those platforms. By using it, you accept that risk and its consequences, including restriction or termination of your account.
- **Your responsibility.** You are responsible for making sure your use complies with the laws of your country and the terms of the services you use. Dubtitles does not bypass copy protection (DRM). It only records audio your browser is already playing.
- **Only lightly tested.** Dubtitles is a personal project. The author has tested it only superficially, for their own use, on their own Mac and the streaming sites they watch. It is not guaranteed to work as described here at all times. Streaming sites change their players without notice, which can break episode detection, timing or recording, and transcriptions can contain mistakes.
- **No affiliation and no warranty.** Dubtitles is not affiliated with or endorsed by any streaming service. It is provided as is, without warranty of any kind (see [LICENSE](LICENSE)). The author accepts no liability for how it is used.
