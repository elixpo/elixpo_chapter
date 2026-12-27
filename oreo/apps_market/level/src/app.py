"""Level — 2-axis bubble and 1-axis bar spirit level using the badge IMU."""

import oreoOS
from oreoOS import api

from . import level_math, render, saved

HOLD_CAL_MS = 700
CAL_SAMPLES = 8


def _acquire_imu(os_obj):
    sensor = getattr(os_obj, "imu", None)
    if sensor is None:
        sensor = getattr(os_obj, "_imu", None)
    if sensor is None:
        try:
            from oreoWare import imu as _imu_mod
            sensor = _imu_mod.detect()
        except Exception:
            sensor = None
        if sensor is not None:
            try:
                os_obj._imu = sensor
            except Exception:
                pass
    if sensor is None:
        return None
    try:
        sensor.wake()
    except Exception:
        return None
    return sensor


class App(oreoOS.App):
    name = "Level"

    def _reset_filter(self):
        self._f_pitch = None
        self._f_roll = None
        self._last_sig = None

    def on_enter(self, os):
        super().on_enter(os)
        self._imu = _acquire_imu(os)
        self._offset = saved.load_offset()
        self._mode = level_math.MODE_BUBBLE
        self._held = False
        self._cal_step = 0
        self._cal_r0 = (0.0, 0.0)
        self._a_down = False
        self._long_fired = False
        self._cal_toast = 0.0
        self._cal_ok = True
        self._raw_pitch = 0.0
        self._raw_roll = 0.0
        self._bar_ang = 0.0
        self._reset_filter()
        self._dirty = True

    def invalidate(self):
        self._a_down = False
        self._long_fired = False
        self._dirty = True

    def on_exit(self):
        if self._imu is not None:
            try:
                self._imu.sleep()
            except Exception:
                pass

    def _read_sample(self):
        ax, ay, az = self._imu.read_accel_g()
        p, r = level_math.accel_to_tilt(ax, ay, az)
        return (ax, ay, az, p, r)

    def _average_raw_tilt(self):
        sp, sr, n = 0.0, 0.0, 0
        for _ in range(CAL_SAMPLES):
            try:
                _, _, _, p, r = self._read_sample()
                sp += p
                sr += r
                n += 1
            except Exception:
                break
        if n == 0:
            return (self._raw_pitch, self._raw_roll)
        return (sp / n, sr / n)

    def _capture_cal_step(self):
        sample = self._average_raw_tilt()
        if self._cal_step == 1:
            self._cal_r0 = sample
            self._cal_step = 2
        else:
            self._offset = level_math.calc_offset_180(self._cal_r0, sample)
            self._cal_ok = saved.save_offset(self._offset[0], self._offset[1])
            self._cal_step = 0
            self._reset_filter()
            self._cal_toast = 1.5
        self._dirty = True

    def on_button_press(self, btn):
        if btn == api.BTN_B:
            if self._cal_step:
                self._cal_step = 0
                self._reset_filter()
                self._dirty = True
            else:
                self.os.quit()
            return
        if self._imu is None:
            return
        if btn == api.BTN_A:
            if self._cal_step:
                self._capture_cal_step()
            else:
                self._a_down = True
                self._long_fired = False

    def on_button_release(self, btn):
        if btn == api.BTN_A and self._a_down:
            self._a_down = False
            if not self._long_fired and not self._cal_step and self._imu is not None:
                self._held = not self._held
                if not self._held:
                    self._reset_filter()
                self._dirty = True

    def update(self, dt):
        if self._cal_toast > 0.0:
            self._cal_toast = max(0.0, self._cal_toast - dt)
            self._dirty = True

        if self._imu is None:
            return

        if self._a_down and not self._long_fired:
            try:
                held_ms = self.os.buttons.pressed_for_ms(api.BTN_A)
            except Exception:
                held_ms = 0
            if held_ms >= HOLD_CAL_MS:
                self._long_fired = True
                self._a_down = False
                self._held = False
                self._cal_step = 1
                self._dirty = True
                return

        if self._held and not self._cal_step:
            return

        try:
            ax, ay, az, raw_p, raw_r = self._read_sample()
        except Exception:
            return

        self._raw_pitch = raw_p
        self._raw_roll = raw_r

        if self._cal_step:
            sig = ("cal", self._cal_step, round(raw_p, 1), round(raw_r, 1))
            if sig != self._last_sig:
                self._last_sig = sig
                self._dirty = True
            return

        cp, cr = level_math.apply_offset(raw_p, raw_r, self._offset)
        self._f_pitch = level_math.ema_step(self._f_pitch, cp, dt)
        self._f_roll = level_math.ema_step(self._f_roll, cr, dt)

        self._mode = level_math.detect_mode(ax, ay, az, self._mode)
        self._bar_ang = level_math.bar_angle_from_accel(ax, ay, self._f_pitch, self._f_roll)

        sig = (
            self._mode,
            self._held,
            self._cal_toast > 0.0,
            round(self._f_pitch, 1),
            round(self._f_roll, 1),
            round(self._bar_ang, 1),
        )
        if sig != self._last_sig:
            self._last_sig = sig
            self._dirty = True

    def draw(self, d):
        if not self._dirty:
            return
        self._dirty = False
        if self._imu is None:
            render.draw_no_imu(d)
        elif self._cal_step:
            render.draw_calibrate(d, self._cal_step, self._raw_pitch, self._raw_roll)
        elif self._mode == level_math.MODE_BAR:
            render.draw_bar(d, self._bar_ang, self._held, self._cal_toast, self._cal_ok)
        else:
            p = self._f_pitch if self._f_pitch is not None else 0.0
            r = self._f_roll if self._f_roll is not None else 0.0
            render.draw_bubble(d, p, r, self._held, self._cal_toast, self._cal_ok)
