//! 系统状态：锁屏、休眠、会话、低电量、热状态、电池、「减弱动态效果」。
//!
//! 观察者必须在主线程注册一次（[`SystemFlags::install_observers`]）；电源类状态由宿主线程定期
//! 调用 [`SystemFlags::refresh_power`] 拉取。

use std::ptr::NonNull;
use std::sync::atomic::{AtomicBool, AtomicU8, Ordering};
use std::sync::Arc;

use block2::RcBlock;
use objc2::rc::Retained;
use objc2::runtime::{NSObjectProtocol, ProtocolObject};
use objc2_app_kit::{
    NSWorkspace, NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification,
    NSWorkspaceScreensDidSleepNotification, NSWorkspaceScreensDidWakeNotification,
    NSWorkspaceSessionDidBecomeActiveNotification, NSWorkspaceSessionDidResignActiveNotification,
};
use objc2_foundation::{
    NSDistributedNotificationCenter, NSNotification, NSNotificationCenter, NSNotificationName,
    NSProcessInfo, NSProcessInfoThermalState,
};

use crate::cg;
use crate::policy::Thermal;

pub struct SystemFlags {
    pub screen_locked: AtomicBool,
    pub screens_asleep: AtomicBool,
    pub session_active: AtomicBool,
    pub reduce_motion: AtomicBool,
    pub low_power: AtomicBool,
    /// 0 = Nominal，1 = Fair，2 = Serious，3 = Critical。
    pub thermal: AtomicU8,
    pub on_battery: AtomicBool,
}

impl SystemFlags {
    pub fn new() -> Arc<Self> {
        Arc::new(SystemFlags {
            screen_locked: AtomicBool::new(false),
            screens_asleep: AtomicBool::new(false),
            session_active: AtomicBool::new(true),
            reduce_motion: AtomicBool::new(false),
            low_power: AtomicBool::new(false),
            thermal: AtomicU8::new(0),
            on_battery: AtomicBool::new(false),
        })
    }

    pub fn thermal(&self) -> Thermal {
        match self.thermal.load(Ordering::Relaxed) {
            1 => Thermal::Fair,
            2 => Thermal::Serious,
            3 => Thermal::Critical,
            _ => Thermal::Nominal,
        }
    }

    /// 「减弱动态效果」只能问 NSWorkspace，而它必须在主线程用。
    pub fn refresh_reduce_motion(&self) {
        let on = NSWorkspace::sharedWorkspace().accessibilityDisplayShouldReduceMotion();
        self.reduce_motion.store(on, Ordering::Relaxed);
    }

    /// 低电量模式、热状态、电池。任意线程可调。
    pub fn refresh_power(&self) {
        let info = NSProcessInfo::processInfo();
        self.low_power
            .store(info.isLowPowerModeEnabled(), Ordering::Relaxed);
        let thermal = match info.thermalState() {
            NSProcessInfoThermalState::Fair => 1,
            NSProcessInfoThermalState::Serious => 2,
            NSProcessInfoThermalState::Critical => 3,
            _ => 0,
        };
        self.thermal.store(thermal, Ordering::Relaxed);
        self.on_battery
            .store(cg::running_on_battery(), Ordering::Relaxed);
    }

    /// 在主线程注册全部观察者。重复调用只会多注册一份，不会出错。
    pub fn install_observers(self: &Arc<Self>) {
        let center = NSWorkspace::sharedWorkspace().notificationCenter();
        observe(
            &center,
            unsafe { NSWorkspaceScreensDidSleepNotification },
            self,
            |f, _| f.screens_asleep.store(true, Ordering::Relaxed),
        );
        observe(
            &center,
            unsafe { NSWorkspaceScreensDidWakeNotification },
            self,
            |f, _| f.screens_asleep.store(false, Ordering::Relaxed),
        );
        observe(
            &center,
            unsafe { NSWorkspaceSessionDidResignActiveNotification },
            self,
            |f, _| f.session_active.store(false, Ordering::Relaxed),
        );
        observe(
            &center,
            unsafe { NSWorkspaceSessionDidBecomeActiveNotification },
            self,
            |f, _| f.session_active.store(true, Ordering::Relaxed),
        );
        observe(
            &center,
            unsafe { NSWorkspaceAccessibilityDisplayOptionsDidChangeNotification },
            self,
            |f, _| f.refresh_reduce_motion(),
        );
        let distributed = NSDistributedNotificationCenter::defaultCenter();
        for (name, locked) in [
            ("com.apple.screenIsLocked", true),
            ("com.apple.screenIsUnlocked", false),
        ] {
            let flags = Arc::clone(self);
            let block = RcBlock::new(move |_note: NonNull<NSNotification>| {
                flags.screen_locked.store(locked, Ordering::Relaxed);
            });
            let token = unsafe {
                distributed.addObserverForName_object_queue_usingBlock(
                    Some(&NSNotificationName::from_str(name)),
                    None,
                    None,
                    &block,
                )
            };
            KEEP_ALIVE.with(|k| k.borrow_mut().push(token));
        }
        self.refresh_reduce_motion();
        self.refresh_power();
    }
}

type Setter = fn(&SystemFlags, bool);

fn observe(
    center: &NSNotificationCenter,
    name: &NSNotificationName,
    flags: &Arc<SystemFlags>,
    set: Setter,
) {
    let flags = Arc::clone(flags);
    let block = RcBlock::new(move |_note: NonNull<NSNotification>| set(&flags, true));
    let token = unsafe {
        center.addObserverForName_object_queue_usingBlock(Some(name), None, None, &block)
    };
    KEEP_ALIVE.with(|k| k.borrow_mut().push(token));
}

thread_local! {
    /// 观察者令牌：释放令牌等于注销，所以必须一直拿着。
    static KEEP_ALIVE: std::cell::RefCell<Vec<Retained<ProtocolObject<dyn NSObjectProtocol>>>> = const { std::cell::RefCell::new(Vec::new()) };
}
