'use strict';

// Every source the runner knows: `{ name, collect({ syncedAt }), write(rows) }`.

module.exports = {
  mds: require('./mds')
};
