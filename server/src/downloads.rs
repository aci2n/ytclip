use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};
use uuid::Uuid;

/// Limits concurrent clip responses. One clip can use at most half of the
/// slots, so a single link cannot block every other clip.
#[derive(Clone)]
pub struct Downloads {
    active: Arc<Mutex<HashMap<Uuid, usize>>>,
    limit: usize,
}

/// Held until the response body is dropped.
pub struct Slot {
    downloads: Downloads,
    clip: Uuid,
}

impl Downloads {
    pub fn new(limit: usize) -> Self {
        Self {
            active: Arc::default(),
            limit,
        }
    }

    pub fn active(&self) -> usize {
        self.active.lock().unwrap().values().sum()
    }

    pub fn acquire(&self, clip: Uuid) -> Option<Slot> {
        let mut active = self.active.lock().unwrap();
        let total: usize = active.values().sum();
        let same_clip = active.get(&clip).copied().unwrap_or(0);
        if total >= self.limit || same_clip >= self.limit.div_ceil(2) {
            return None;
        }
        active.insert(clip, same_clip + 1);
        Some(Slot {
            downloads: self.clone(),
            clip,
        })
    }
}

impl Drop for Slot {
    fn drop(&mut self) {
        let mut active = self.downloads.active.lock().unwrap();
        if let Some(count) = active.get_mut(&self.clip) {
            *count -= 1;
            if *count == 0 {
                active.remove(&self.clip);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_clip_cannot_use_every_slot() {
        let downloads = Downloads::new(4);
        let [popular, other, third] = [(); 3].map(|_| Uuid::new_v4());
        let held = [(); 2].map(|_| downloads.acquire(popular).unwrap());
        assert!(downloads.acquire(popular).is_none());
        let _other = [(); 2].map(|_| downloads.acquire(other).unwrap());
        assert!(downloads.acquire(third).is_none());
        drop(held);
        assert!(downloads.acquire(third).is_some());
        assert_eq!(downloads.active.lock().unwrap().len(), 1);
    }
}
