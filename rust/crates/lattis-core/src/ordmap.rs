//! Insertion-ordered map/set mirroring JavaScript `Map`/`Set` iteration
//! semantics. The TypeScript engine accumulates floating-point scores while
//! iterating these collections, so iteration order is part of the observable
//! behavior and must be reproduced exactly.

use std::borrow::Borrow;
use std::collections::HashMap;
use std::hash::Hash;

/// Insertion-ordered set. Re-adding an existing element keeps its original
/// position, matching `Set.add` in JavaScript.
#[derive(Clone, Debug, Default)]
pub struct OrderedSet<T: Eq + Hash + Clone> {
    order: Vec<T>,
    index: HashMap<T, usize>,
}

impl<T: Eq + Hash + Clone> OrderedSet<T> {
    pub fn new() -> Self {
        Self {
            order: Vec::new(),
            index: HashMap::new(),
        }
    }

    /// Returns true when the element was newly inserted.
    pub fn add(&mut self, value: T) -> bool {
        if self.index.contains_key(&value) {
            return false;
        }
        self.index.insert(value.clone(), self.order.len());
        self.order.push(value);
        true
    }

    pub fn contains<Q>(&self, value: &Q) -> bool
    where
        T: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        self.index.contains_key(value)
    }

    pub fn len(&self) -> usize {
        self.order.len()
    }

    pub fn iter(&self) -> impl Iterator<Item = &T> {
        self.order.iter()
    }

    #[allow(dead_code)]
    pub fn into_vec(self) -> Vec<T> {
        self.order
    }
}

impl<T: Eq + Hash + Clone> FromIterator<T> for OrderedSet<T> {
    fn from_iter<I: IntoIterator<Item = T>>(iter: I) -> Self {
        let mut set = OrderedSet::new();
        for item in iter {
            set.add(item);
        }
        set
    }
}

/// Insertion-ordered map. `insert` on an existing key updates the value in
/// place without changing its position; `remove` followed by `insert` moves
/// the key to the end, matching `Map.delete` + `Map.set` in JavaScript.
#[derive(Clone, Debug, Default)]
pub struct OrderedMap<K: Eq + Hash + Clone, V> {
    order: Vec<K>,
    index: HashMap<K, usize>,
    values: HashMap<K, V>,
}

impl<K: Eq + Hash + Clone, V> OrderedMap<K, V> {
    pub fn new() -> Self {
        Self {
            order: Vec::new(),
            index: HashMap::new(),
            values: HashMap::new(),
        }
    }

    pub fn insert(&mut self, key: K, value: V) {
        if !self.index.contains_key(&key) {
            self.index.insert(key.clone(), self.order.len());
            self.order.push(key.clone());
        }
        self.values.insert(key, value);
    }

    pub fn get<Q>(&self, key: &Q) -> Option<&V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        self.values.get(key)
    }

    pub fn get_mut<Q>(&mut self, key: &Q) -> Option<&mut V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        self.values.get_mut(key)
    }

    pub fn contains_key<Q>(&self, key: &Q) -> bool
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        self.index.contains_key(key)
    }

    pub fn remove<Q>(&mut self, key: &Q) -> Option<V>
    where
        K: Borrow<Q>,
        Q: Hash + Eq + ?Sized,
    {
        if !self.index.contains_key(key) {
            return None;
        }
        self.index.remove(key);
        self.order.retain(|k| k.borrow() != key);
        for (pos, k) in self.order.iter().enumerate() {
            self.index.insert(k.clone(), pos);
        }
        self.values.remove(key)
    }

    pub fn len(&self) -> usize {
        self.order.len()
    }

    pub fn keys(&self) -> impl Iterator<Item = &K> {
        self.order.iter()
    }

    pub fn iter(&self) -> impl Iterator<Item = (&K, &V)> {
        self.order.iter().map(move |k| {
            (
                k,
                self.values
                    .get(k)
                    .expect("ordered map invariant: every ordered key has a value"),
            )
        })
    }
}
