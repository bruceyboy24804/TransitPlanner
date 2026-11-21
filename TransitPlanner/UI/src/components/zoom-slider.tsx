import { Button, Icon, Tooltip } from "cs2/ui";
import { vanilla } from "../vanilla";
import styles from "./zoom-slider.module.scss";

// Traffic's ZoomSlider (readable/Traffic.mjs, `ZoomSlider` + its `slider_Slider` wrapper): the
// game's own Slider on the game's slider theme with no fill, a fixed-width readout, and a flat
// reset button with the circular-arrow glyph and a tooltip. The value is the zoom factor itself,
// stepped linearly, left = most zoomed in.

const ZOOM_STEP = 0.05;

export const ZoomSlider = ({ value, min, max, readout, onChange, onReset, resetTooltip }: {
    readonly value: number; readonly min: number; readonly max: number; readonly readout: string;
    readonly onChange: (value: number) => void; readonly onReset: () => void; readonly resetTooltip: string;
}): JSX.Element => {
    const { Slider } = vanilla;
    const transformer = vanilla.useStepTransformer(ZOOM_STEP);
    return (
        <div className={styles.zoom}>
            <span className={styles.label}>Zoom</span>
            <Slider className={styles.slider} theme={{ ...vanilla.sliderTheme, slider: `${vanilla.sliderTheme.slider} ${styles.track}` }}
                start={min} end={max} gamepadStep={ZOOM_STEP} value={value} noFill valueTransformer={transformer} onChange={onChange} />
            <span className={styles.readout}>{readout}</span>
            <Tooltip tooltip={resetTooltip} direction="up">
                <Button variant="flat" className={styles.reset} onSelect={onReset}>
                    <Icon tinted className={styles.resetIcon} src="Media/Glyphs/ArrowCircular.svg" />
                </Button>
            </Tooltip>
        </div>
    );
};
