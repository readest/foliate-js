// A magnifier beside a selection handle being dragged, over the text the finger
// covers. It is drawn inside the page's own document, where the book's CSS
// variables, @font-face fonts and styles apply.
export class Loupe {
    #doc = null
    #element = null
    #scaler = null
    #content = null
    #overlayer = null

    // `winX`, `winY`: what to show, in main-window (screen) coordinates.
    // `build` makes a copy of the document, once per drag. `draw`, if given,
    // fills that copy on every move, with the part to show in document
    // coordinates. `scale`: how large the document's frame is drawn on screen.
    // `bounds`: where the loupe has to stay, in window coordinates.
    show(doc, winX, winY, {
        build, draw, overlayer, bounds, scale = 1,
        isVertical, color, gap, margin, radius, magnification,
    }) {
        if (this.#doc !== doc) this.hide()
        this.#doc = doc
        const frameRect = doc.defaultView.frameElement.getBoundingClientRect()
        const { left, top, right, bottom } = bounds ?? frameRect
        // Cursor from the frame's corner, in screen pixels.
        const vpX = winX - frameRect.left
        const vpY = winY - frameRect.top

        // Cursor in document coordinates (accounts for scroll).
        const scrollX = doc.scrollingElement?.scrollLeft ?? 0
        const scrollY = doc.scrollingElement?.scrollTop ?? 0
        const docX = vpX / scale + scrollX
        const docY = vpY / scale + scrollY
        const zoom = magnification * scale

        // Capsule dimensions: elongated along the reading direction.
        // For horizontal text the capsule is wider; for vertical it is taller.
        const shortSide = radius * 2
        const longSide = Math.round(radius * 3.6)
        const width = isVertical ? shortSide : longSide
        const height = isVertical ? longSide : shortSide
        const halfW = width / 2
        const halfH = height / 2
        const borderRadius = shortSide / 2 // fully rounded ends

        // Position loupe above the cursor (or to the left for vertical text).
        const clamp = (x, min, max) => Math.max(min, Math.min(x, max))
        const loupeLeft = clamp(isVertical ? vpX - width - gap : vpX - halfW,
            left - frameRect.left + margin, right - frameRect.left - width - margin)
        const loupeTop = clamp(isVertical ? vpY - halfH : vpY - height - gap,
            top - frameRect.top + margin, bottom - frameRect.top - height - margin)

        // Build the loupe DOM once per drag; moves only reposition it.
        if (!this.#element?.isConnected) {
            this.#element = doc.createElement('div')
            this.#scaler = doc.createElement('div')
            this.#content = build()
            this.#scaler.append(this.#content)

            const cursorLen = Math.round(shortSide * 0.44)
            const cursor = doc.createElement('div')
            cursor.style.cssText = isVertical
                ? `position:absolute;left:calc(50% - ${cursorLen / 2}px);top:50%;`
                + `margin-top:-1px;width:${cursorLen}px;height:2px;background:${color};pointer-events:none;z-index:1;box-sizing:border-box;`
                : `position:absolute;left:50%;top:calc(50% - ${cursorLen / 2}px);`
                + `margin-left:-1px;width:2px;height:${cursorLen}px;background:${color};pointer-events:none;z-index:1;box-sizing:border-box;`

            this.#element.append(this.#scaler, cursor)
            doc.documentElement.append(this.#element)

            // Static loupe shell styles (set once). In a scaled frame the shell
            // is scaled back, so its own lengths are screen pixels.
            this.#element.style.cssText = `
                position: absolute;
                width: ${width}px;
                height: ${height}px;
                border-radius: ${borderRadius}px;
                overflow: hidden;
                border: 2.5px solid ${color};
                box-shadow: 0 6px 24px rgba(0,0,0,0.28);
                background-color: var(--theme-bg-color);
                z-index: 9999;
                pointer-events: none;
                user-select: none;
                box-sizing: border-box;
                contain: strict;
                ${scale === 1 ? '' : `transform: scale(${1 / scale}); transform-origin: 0 0;`}
            `

            // Static scaler styles (set once; only left/top change per move).
            this.#scaler.style.cssText = `
                position: absolute;
                transform: scale(${zoom});
                transform-origin: 0 0;
                pointer-events: none;
            `
        }

        // Update only the dynamic position values (fast path on every move).
        // Map document point (docX, docY) to loupe centre:
        //   visual_pos = offset + coord × zoom = halfW (or halfH)
        //   ⟹ offset = half − coord × zoom
        this.#scaler.style.left = `${halfW - docX * zoom}px`
        this.#scaler.style.top = `${halfH - docY * zoom}px`
        this.#scaler.style.width = `${doc.documentElement.scrollWidth}px`
        this.#scaler.style.height = `${doc.documentElement.scrollHeight}px`
        this.#element.style.left = `${loupeLeft / scale + scrollX}px`
        this.#element.style.top = `${loupeTop / scale + scrollY}px`
        draw?.(this.#content, {
            left: docX - halfW / zoom,
            top: docY - halfH / zoom,
            width: width / zoom,
            height: height / zoom,
            zoom,
        })

        // Cut a capsule-shaped hole in the overlayer so highlights don't paint
        // over the loupe.
        this.#overlayer = overlayer
        if (overlayer) {
            const overlayerRect = overlayer.element.getBoundingClientRect()
            const pad = 3
            overlayer.setHole(
                (loupeLeft + halfW + frameRect.left - overlayerRect.left) / scale,
                (loupeTop + halfH + frameRect.top - overlayerRect.top) / scale,
                (width + pad * 2) / scale, (height + pad * 2) / scale, (borderRadius + pad) / scale)
        }
    }
    // Drop the copy instead of keeping it hidden for the next drag: it would
    // miss any layout or content change in between and show other text than the
    // text under the handle (readest/readest#8622). Showing a hidden copy costs
    // nearly as much, since it has to be laid out again anyway.
    hide() {
        this.#element?.remove()
        this.#overlayer?.clearHole()
        this.#doc = this.#element = this.#scaler = this.#content = this.#overlayer = null
    }
}
