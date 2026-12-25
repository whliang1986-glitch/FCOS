#[cfg(target_os = "windows")]
mod imp {
    use std::ffi::c_void;
    use std::os::windows::io::AsRawHandle;
    use std::process::Child;
    use std::sync::OnceLock;

    const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS: u32 = 9;
    const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE: u32 = 0x0000_2000;

    #[repr(C)]
    #[derive(Default)]
    struct IoCounters {
        read_operation_count: u64,
        write_operation_count: u64,
        other_operation_count: u64,
        read_transfer_count: u64,
        write_transfer_count: u64,
        other_transfer_count: u64,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectBasicLimitInformation {
        per_process_user_time_limit: i64,
        per_job_user_time_limit: i64,
        limit_flags: u32,
        minimum_working_set_size: usize,
        maximum_working_set_size: usize,
        active_process_limit: u32,
        affinity: usize,
        priority_class: u32,
        scheduling_class: u32,
    }

    #[repr(C)]
    #[derive(Default)]
    struct JobObjectExtendedLimitInformation {
        basic_limit_information: JobObjectBasicLimitInformation,
        io_info: IoCounters,
        process_memory_limit: usize,
        job_memory_limit: usize,
        peak_process_memory_used: usize,
        peak_job_memory_used: usize,
    }

    #[link(name = "kernel32")]
    extern "system" {
        fn CreateJobObjectW(lp_job_attributes: *mut c_void, lp_name: *const u16) -> *mut c_void;
        fn SetInformationJobObject(
            h_job: *mut c_void,
            job_object_information_class: u32,
            lp_job_object_information: *const c_void,
            cb_job_object_information_length: u32,
        ) -> i32;
        fn AssignProcessToJobObject(h_job: *mut c_void, h_process: *mut c_void) -> i32;
        fn TerminateJobObject(h_job: *mut c_void, exit_code: u32) -> i32;
        fn CloseHandle(h: *mut c_void) -> i32;
        fn CreateMutexW(
            lp_mutex_attributes: *mut c_void,
            b_initial_owner: i32,
            lp_name: *const u16,
        ) -> *mut c_void;
        fn CreateEventW(
            lp_event_attributes: *mut c_void,
            b_manual_reset: i32,
            b_initial_state: i32,
            lp_name: *const u16,
        ) -> *mut c_void;
        fn OpenEventW(dw_desired_access: u32, b_inherit_handle: i32, lp_name: *const u16) -> *mut c_void;
        fn SetEvent(h_event: *mut c_void) -> i32;
        fn WaitForSingleObject(h_handle: *mut c_void, dw_milliseconds: u32) -> u32;
        fn GetLastError() -> u32;
    }

    const EVENT_MODIFY_STATE: u32 = 0x0002;
    const WAIT_OBJECT_0: u32 = 0x0000_0000;
    const INFINITE: u32 = 0xFFFF_FFFF;

    const ERROR_ALREADY_EXISTS: u32 = 183;
    #[allow(dead_code)]
    struct InstanceMutex(usize);
    static INSTANCE_MUTEX: OnceLock<InstanceMutex> = OnceLock::new();

    /// Windows 命名互斥体单实例锁：防止双开 FCOS 造成 :18730 端口冲突与 localStorage/Outbox 竞态。
    pub fn acquire_single_instance(name: &str) -> bool {
        let wide: Vec<u16> = name.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            let handle = CreateMutexW(std::ptr::null_mut(), 0, wide.as_ptr());
            if handle.is_null() {
                return true;
            }
            let err = GetLastError();
            if err == ERROR_ALREADY_EXISTS {
                let _ = CloseHandle(handle);
                return false;
            }
            let _ = INSTANCE_MUTEX.set(InstanceMutex(handle as usize));
            true
        }
    }

    /// 第二实例唤醒已常驻托盘的主实例窗口（零 CPU、无需 HTTP 端口）。
    pub fn signal_existing_instance_wakeup(event_name: &str) -> bool {
        let wide: Vec<u16> = event_name.encode_utf16().chain(std::iter::once(0)).collect();
        unsafe {
            let h = OpenEventW(EVENT_MODIFY_STATE, 0, wide.as_ptr());
            if h.is_null() {
                return false;
            }
            let ok = SetEvent(h) != 0;
            let _ = CloseHandle(h);
            ok
        }
    }

    /// 主实例阻塞等待双击图标唤醒事件，收到后执行回调置顶主窗口。
    pub fn listen_instance_wakeup<F>(event_name: &str, mut on_wake: F)
    where
        F: FnMut() + Send + 'static,
    {
        let wide: Vec<u16> = event_name.encode_utf16().chain(std::iter::once(0)).collect();
        std::thread::spawn(move || unsafe {
            let h = CreateEventW(std::ptr::null_mut(), 0, 0, wide.as_ptr());
            if h.is_null() {
                return;
            }
            loop {
                let res = WaitForSingleObject(h, INFINITE);
                if res == WAIT_OBJECT_0 {
                    on_wake();
                } else {
                    break;
                }
            }
            let _ = CloseHandle(h);
        });
    }

    unsafe fn create_kill_on_close_job() -> *mut c_void {
        let job = CreateJobObjectW(std::ptr::null_mut(), std::ptr::null());
        if !job.is_null() {
            let mut info = JobObjectExtendedLimitInformation::default();
            info.basic_limit_information.limit_flags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let _ = SetInformationJobObject(
                job,
                JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
                &info as *const _ as *const c_void,
                std::mem::size_of::<JobObjectExtendedLimitInformation>() as u32,
            );
        }
        job
    }

    /// Process-wide Job Object: ensures managed long-lived child daemons (e.g. QTS apid)
    /// are killed automatically by the OS even if FCOS.exe crashes or is force-terminated.
    struct PersistentJob(usize);
    static PERSISTENT_JOB: OnceLock<PersistentJob> = OnceLock::new();

    #[allow(dead_code)]
    pub fn attach_persistent_child(child: &Child) {
        let h = PERSISTENT_JOB.get_or_init(|| PersistentJob(unsafe { create_kill_on_close_job() } as usize));
        let job = h.0 as *mut c_void;
        if !job.is_null() {
            unsafe {
                let _ = AssignProcessToJobObject(job, child.as_raw_handle());
            }
        }
    }

    /// Scoped per-command Job Object: kills the entire process tree (including cmd.exe / venv grandchildren)
    /// immediately on terminate or drop (KILL_ON_JOB_CLOSE).
    pub struct ScopedChildJob(*mut c_void);

    // SAFETY: Windows Job Object HANDLEs can be sent across threads and closed/terminated on another thread.
    unsafe impl Send for ScopedChildJob {}

    impl ScopedChildJob {
        pub fn attach(child: &Child) -> Option<Self> {
            unsafe {
                let job = create_kill_on_close_job();
                if job.is_null() {
                    return None;
                }
                if AssignProcessToJobObject(job, child.as_raw_handle()) == 0 {
                    let _ = CloseHandle(job);
                    return None;
                }
                Some(Self(job))
            }
        }

        pub fn terminate(&self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = TerminateJobObject(self.0, 1);
                }
            }
        }
    }

    impl Drop for ScopedChildJob {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe {
                    let _ = CloseHandle(self.0);
                }
                self.0 = std::ptr::null_mut();
            }
        }
    }
}

#[cfg(target_os = "windows")]
pub use imp::{
    acquire_single_instance, listen_instance_wakeup, signal_existing_instance_wakeup,
    ScopedChildJob,
};

#[cfg(not(target_os = "windows"))]
pub fn acquire_single_instance(_name: &str) -> bool {
    true
}

#[cfg(not(target_os = "windows"))]
pub fn signal_existing_instance_wakeup(_event_name: &str) -> bool {
    false
}

#[cfg(not(target_os = "windows"))]
pub fn listen_instance_wakeup<F>(_event_name: &str, _on_wake: F)
where
    F: FnMut() + Send + 'static,
{
}
