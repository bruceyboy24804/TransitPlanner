import classNames from "classnames";
import styles from "./planner.module.scss";

/**
 * Traffic's segmented toggle: a rounded well holding small option pills, the chosen one filled
 * with the accent. Single choice by `value`; with `multi`, each option is lit by `on(key)` and a
 * click just reports the key (toggles and one-shot actions in one strip).
 */
export const Segmented = <T,>({ value, options, onChange, tips, multi, on, disabled }: {
    value: T | null;
    options: [string, T][];
    onChange: (v: T) => void;
    tips?: (string | undefined)[];
    multi?: boolean;
    on?: (v: T) => boolean;
    disabled?: (v: T) => boolean;
}) => (
    <div className={styles.segTrack}>
        {options.map(([label, v], i) => {
            const lit = multi ? !!on?.(v) : v === value;
            const off = !!disabled?.(v);
            return (
                <button key={label} title={tips?.[i]} disabled={off}
                    className={classNames(styles.segOption, lit && styles.segOn, off && styles.segOff)}
                    onClick={off ? undefined : () => onChange(v)}>
                    {label}
                </button>
            );
        })}
    </div>
);
