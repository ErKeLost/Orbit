//! 可调参数与强度预设。
//!
//! 所有长度单位是逻辑点（pt），时间单位是秒，面积单位是 pt²。

/// 降雪强度档位。
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash)]
pub enum Intensity {
    Light,
    #[default]
    Normal,
    Heavy,
    Blizzard,
}

impl Intensity {
    pub const ALL: [Intensity; 4] = [
        Intensity::Light,
        Intensity::Normal,
        Intensity::Heavy,
        Intensity::Blizzard,
    ];

    /// 持久化与前端使用的稳定键名。
    pub const fn key(self) -> &'static str {
        match self {
            Intensity::Light => "light",
            Intensity::Normal => "normal",
            Intensity::Heavy => "heavy",
            Intensity::Blizzard => "blizzard",
        }
    }

    /// 界面显示名。
    pub const fn label(self) -> &'static str {
        match self {
            Intensity::Light => "小雪",
            Intensity::Normal => "中雪",
            Intensity::Heavy => "大雪",
            Intensity::Blizzard => "暴雪",
        }
    }

    pub fn from_key(key: &str) -> Option<Intensity> {
        Intensity::ALL.into_iter().find(|level| level.key() == key)
    }
}

/// 一整套可调参数。`Config::for_intensity` 给出预设，宿主可以在此基础上覆盖个别字段。
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Config {
    /// 每百万 pt² 屏幕面积上，空中雪花的目标数量。
    pub density_per_mp: f32,
    /// 每片雪花落地后形成的面积倍率：越大堆积越快。
    pub flake_area_scale: f32,
    /// 前景虚化大雪花（不落地）的占比。
    pub bokeh_fraction: f32,
    /// 下落速度倍率。
    pub fall_speed: f32,
    /// 风力倍率。
    pub wind: f32,
    /// 地面雪堆的最大厚度（pt）。
    pub ground_depth: f32,
    /// 窗沿雪帽的最大厚度（pt）。
    pub ledge_depth: f32,
    /// 融化速度倍率。
    pub melt_rate: f32,
    /// 是否启用铲雪车与圣诞老人。
    pub characters: bool,
    /// 雪堆够深时是否自动派铲雪车。
    pub auto_plow: bool,
    /// 地面平均厚度占到最大厚度的这个比例时自动出车。
    pub plow_threshold: f32,
    /// 两次出车之间的最短间隔（秒）。
    pub plow_cooldown: f32,
    /// 铲雪车速度（pt/s）。
    pub plow_speed: f32,
    /// 是否启用圣诞老人。
    pub santa: bool,
    /// 鼠标划过时是否把雪推开。
    pub cursor_carve: bool,
    /// 焦点窗口范围内雪花的不透明度倍率（1 表示不变暗）。
    pub focus_dim: f32,
    /// 场景启动时先「快进」这么多秒，让地面和窗沿已经有一定积雪。
    pub prewarm_secs: f32,
    /// 动态效果缩放：系统开启「减弱动态效果」时应小于 1。
    pub motion_scale: f32,
}

impl Default for Config {
    fn default() -> Self {
        Config::for_intensity(Intensity::Normal)
    }
}

impl Config {
    pub const fn for_intensity(level: Intensity) -> Config {
        let (density_per_mp, flake_area_scale, bokeh_fraction, fall_speed, wind, melt_rate) =
            match level {
                Intensity::Light => (240.0, 5.0, 0.010, 0.9, 0.5, 1.3),
                Intensity::Normal => (430.0, 8.0, 0.020, 1.0, 1.0, 1.0),
                Intensity::Heavy => (760.0, 10.0, 0.025, 1.15, 1.6, 0.8),
                Intensity::Blizzard => (1200.0, 12.0, 0.0, 1.5, 3.2, 0.6),
            };
        Config {
            density_per_mp,
            flake_area_scale,
            bokeh_fraction,
            fall_speed,
            wind,
            melt_rate,
            ground_depth: 40.0,
            ledge_depth: 14.0,
            characters: true,
            auto_plow: true,
            plow_threshold: 0.30,
            plow_cooldown: 60.0,
            plow_speed: 150.0,
            santa: true,
            cursor_carve: true,
            focus_dim: 0.6,
            prewarm_secs: 150.0,
            motion_scale: 1.0,
        }
    }

    /// 切换强度时保留宿主覆盖过的行为开关（角色、鼠标、焦点变暗、预热）。
    pub fn with_intensity(mut self, level: Intensity, keep: &Config) -> Config {
        let preset = Config::for_intensity(level);
        self.density_per_mp = preset.density_per_mp;
        self.flake_area_scale = preset.flake_area_scale;
        self.bokeh_fraction = preset.bokeh_fraction;
        self.fall_speed = preset.fall_speed;
        self.wind = preset.wind;
        self.melt_rate = preset.melt_rate;
        self.characters = keep.characters;
        self.auto_plow = keep.auto_plow;
        self.santa = keep.santa;
        self.cursor_carve = keep.cursor_carve;
        self.focus_dim = keep.focus_dim;
        self.prewarm_secs = keep.prewarm_secs;
        self.motion_scale = keep.motion_scale;
        self
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn keys_round_trip() {
        for level in Intensity::ALL {
            assert_eq!(Intensity::from_key(level.key()), Some(level));
        }
        assert_eq!(Intensity::from_key("nope"), None);
    }

    #[test]
    fn presets_are_monotonic_in_snowfall() {
        let levels = Intensity::ALL;
        for pair in levels.windows(2) {
            let a = Config::for_intensity(pair[0]);
            let b = Config::for_intensity(pair[1]);
            assert!(b.density_per_mp > a.density_per_mp);
            assert!(b.flake_area_scale > a.flake_area_scale);
            assert!(b.wind > a.wind);
        }
    }

    #[test]
    fn switching_intensity_keeps_behaviour_switches() {
        let mut keep = Config::for_intensity(Intensity::Normal);
        keep.characters = false;
        keep.cursor_carve = false;
        let next = Config::for_intensity(Intensity::Normal).with_intensity(Intensity::Heavy, &keep);
        assert!(!next.characters);
        assert!(!next.cursor_carve);
        assert_eq!(
            next.density_per_mp,
            Config::for_intensity(Intensity::Heavy).density_per_mp
        );
    }
}
