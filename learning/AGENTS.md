# Learning repositories

Use this guide when adding an original-textbook PDF view to a learning companion. Read the owning repository's instructions and reuse its reader, navigation, and preview server. [Digital Design](digital_design/README.md) is the reference implementation. Keep the implementation on a feature branch in the owning repository and follow the reviewed pull request workflow for any later root pin update.

## Local textbook files

- Use a local, ignored `textbooks/` directory in the companion checkout. It may point to the matching directory under `learning/textbooks/`. Keep the PDFs, extracts, and filesystem links to them out of commits and public deployment artifacts.
- List the expected PDF filenames and edition labels in a JSON catalog under `data/`. Probe the listed same-origin files with HTTP `HEAD` and require a successful response with `Content-Type: application/pdf`. Offer only the editions present. Hide **Show original** when none are available and keep the notes usable.
- Keep public hosting static. For local preview, restrict PDF requests to the intended textbook directory and serve the files as `application/pdf`. Support `HEAD` and byte-range `GET`, with correct `Content-Length` and `Content-Range` headers. Stream requested bytes from disk. [Digital Design preview server](digital_design/scripts/serve.mjs)

## Section mapping and rendering

- Map each notes document and stable section anchor to the **one-based page number in the PDF** for each supported edition. Inspect the relevant pages of the exact printing or scan. Record the edition, textbook section, and printed folio where available. Covers, front matter, and two-page scans can make the PDF index differ from the printed number.
- Use an inspected document-start page as a fallback for headings without their own entry. Mark an explicitly unavailable section with `null` and show an unavailable message for that edition. Map related examples through explicit aliases when appropriate. Keep these mappings and the viewer's wording in JSON. [Example catalog](digital_design/data/textbooks.json) · [Evidence ledger](digital_design/editions/SOURCES.md)
- Reuse the companion's PDF renderer. For a plain static reader, vendor a pinned PDF.js release with its worker, required runtime assets, and license notices. Load it on demand. Cache the loaded document per edition for the lifetime of the reader and render only the requested page. Use byte ranges where supported and cancel superseded renders so rapid navigation displays the latest request. [Rendering reference](digital_design/assets/textbook.js)

## Reader behavior

- Use **Show original** and **Hide original** to toggle the viewer from the current notes section. On desktop, split the available reading width evenly between notes on the left and the PDF on the right, with independent scrolling and the PDF pane extending to the bottom of the viewport. Stack the panes on narrow screens. Keep the library collapsible so both desktop panes can gain space.
- Put the edition picker, Previous, page counter, and Next on one toolbar row. Give the picker an accessible name. Keep the **Show Browse** / **Hide Browse** toggle beside the Original toggle at the top right. Give both buttons matching styling and stable widths across their states.
- Follow document navigation, deep links, and the active section as the notes scroll. Changing editions goes to the corresponding page for the same section. Preserve the notes position when showing or hiding the PDF or collapsing the library. [Reader reference](digital_design/assets/reader.js)

## Verification

- Start the companion's local preview server. In a browser, check desktop and narrow layouts, opening and closing the viewer, section navigation, previous and next pages, edition changes, and library collapse.
- Test with several editions, a missing edition, and no local PDFs. Check an unmapped section. In the network log, verify that returning to an opened edition does not download the entire file again. Check that local PDFs are ignored by Git and absent from the public artifact.
- Run the applicable repository checks and report exactly which commands and browser scenarios passed.
